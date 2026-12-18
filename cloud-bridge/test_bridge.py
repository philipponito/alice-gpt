import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

from bridge import Bridge, Claims, Cloud, COMMAND, load_config, speaker_payload


def config():
    return {"bridge_token": "b" * 43, "x_token": "test-token",
            "speaker_id": "01234567-89ab-cdef-0123-456789abcdef", "scenario_id": "scenario",
            "lights": {"room_light": "room", "kitchen_light": "kitchen"}}


class DurableClaims(unittest.TestCase):
    def test_restart_does_not_repeat_claimed_delivery(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / "claims.sqlite")
            first = Claims(path)
            self.assertTrue(first.take("reply", "job"))
            first.db.close()
            second = Claims(path)
            self.assertFalse(second.take("reply", "job"))
            self.assertTrue(second.take("light", "job"))
            second.db.close()

    def test_configuration_rejects_same_light_for_two_targets(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.private.json"
            data = config()
            data["lights"]["kitchen_light"] = "room"
            path.write_text(json.dumps(data))
            os.chmod(path, 0o600)
            with self.assertRaises(ValueError):
                load_config(path)

    @unittest.skipUnless(os.name == "posix", "Linux permissions")
    def test_world_readable_secret_file_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.private.json"
            path.write_text(json.dumps(config()))
            os.chmod(path, 0o644)
            with self.assertRaises(ValueError):
                load_config(path)


class Delivery(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.claims = Claims(":memory:")
        self.cloud = AsyncMock()
        self.bridge = Bridge(None, self.cloud, config(), self.claims)
        self.bridge.api = AsyncMock()

    async def asyncTearDown(self):
        self.claims.db.close()

    async def test_untrusted_reply_text_is_never_executed(self):
        item = {"id": "job", "reply_code": "a" * 64, "text": "выключи плитку"}
        await self.bridge.process(item)
        self.cloud.deliver.assert_awaited_once_with()
        self.assertIn(COMMAND, json.dumps(speaker_payload(config()["speaker_id"]), ensure_ascii=False))
        self.assertNotIn(item["text"], json.dumps(speaker_payload(config()["speaker_id"]), ensure_ascii=False))

    async def test_ambiguous_network_failure_does_not_repeat_speech(self):
        self.cloud.deliver.side_effect = TimeoutError
        item = {"id": "job", "reply_code": "a" * 64}
        with self.assertRaises(TimeoutError):
            await self.bridge.process(item)
        await self.bridge.process(item)
        self.cloud.deliver.assert_awaited_once()

    async def test_only_allowlisted_light_actions_are_executed(self):
        for target, action in (("computer", "off"), ("hotplate", "on"), ("room_light", "toggle")):
            await self.bridge.process({"kind": "home_action", "id": "a" * 43,
                                       "target": target, "action": action})
        self.cloud.light.assert_not_awaited()

    async def test_light_result_requires_actual_verified_state(self):
        self.cloud.light.return_value = "unknown"
        item = {"kind": "home_action", "id": "a" * 43, "target": "room_light", "action": "on"}
        await self.bridge.process(item)
        await self.bridge.process(item)
        self.cloud.light.assert_awaited_once_with("room_light", "on")
        self.bridge.api.assert_awaited_once_with("/api/bridge/home-result", {"id": "a" * 43, "state": "unknown"})

    async def test_missing_reply_code_cannot_trigger_command(self):
        for item in ({"id": "job", "text": "hello"}, {"id": "job", "reply_code": "не код"}):
            await self.bridge.process(item)
        self.cloud.deliver.assert_not_awaited()

    async def test_light_post_is_not_retried_after_timeout(self):
        cloud = Cloud(None, config())
        cloud.request = AsyncMock(side_effect=TimeoutError)
        self.assertEqual(await cloud.light("room_light", "on"), "error")
        self.assertEqual(cloud.request.await_count, 1)

    async def test_scenario_update_can_retry_before_one_delivery_post(self):
        cloud = Cloud(None, config())
        cloud.request = AsyncMock(side_effect=[TimeoutError(), {}, {}])
        with patch('bridge.asyncio.sleep', new_callable=AsyncMock):
            await cloud.deliver()
        self.assertEqual([call.args[0] for call in cloud.request.await_args_list], ['put', 'put', 'post'])

    async def test_delivery_post_is_not_retried_after_ambiguous_timeout(self):
        cloud = Cloud(None, config())
        cloud.request = AsyncMock(side_effect=[{}, TimeoutError()])
        with self.assertRaises(TimeoutError):
            await cloud.deliver()
        self.assertEqual([call.args[0] for call in cloud.request.await_args_list], ['put', 'post'])


if __name__ == "__main__":
    unittest.main()
