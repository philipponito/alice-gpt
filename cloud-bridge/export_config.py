"""Run inside HA Core. Save migration credentials locally, never to stdout."""
import asyncio
import json
import os
from pathlib import Path
import sys
import types

import aiohttp


async def build_config():
    package = types.ModuleType("export_yandex")
    package.__path__ = ["/config/custom_components/yandex_station/core"]
    sys.modules[package.__name__] = package
    from export_yandex.yandex_session import YandexSession
    entries = json.loads(Path("/config/.storage/core.config_entries").read_text())["data"]["entries"]
    yandex_entries = [e for e in entries if e["domain"] == "yandex_station"]
    bridges = [e for e in entries if e["domain"] == "alice_gpt_voice"]
    if len(yandex_entries) != 1 or len(bridges) != 1:
        raise ValueError("select_account")
    registry = json.loads(Path("/config/.storage/core.entity_registry").read_text())["data"]["entities"]
    selected = [e for e in registry if e["entity_id"] == bridges[0]["data"]["entity_id"]]
    if len(selected) != 1:
        raise ValueError("selected_speaker_missing")
    async with aiohttp.ClientSession() as client:
        session = YandexSession(client, x_token=yandex_entries[0]["data"]["x_token"])
        if not await session.refresh_cookies():
            raise ValueError("login_needed")
        response = await session.get("https://iot.quasar.yandex.ru/m/v3/user/devices")
        data = await response.json()
        devices = [d for h in data["households"] for d in h.get("all", [])]
        # Match the previously selected HA speaker, not the first speaker by name.
        speakers = []
        for device in devices:
            if not device.get("type", "").startswith("devices.types.smart_speaker"):
                continue
            response = await session.get("https://iot.quasar.yandex.ru/m/user/devices/" + device["id"] + "/configuration")
            info = await response.json()
            if info.get("quasar_info", {}).get("device_id") == selected[0]["unique_id"]:
                speakers.append(device)
        if len(speakers) != 1:
            raise ValueError("speaker_mapping_unverified")
        speaker = speakers[0]
        lights = {}
        for key, entity_id in (("room_light", "light.komnata_na_tretem_rozetka"),
                               ("kitchen_light", "light.kukhnia_lampa_kukhonnaia")):
            entities = [e for e in registry if e["entity_id"] == entity_id and e.get("platform") == "yandex_station"]
            if len(entities) != 1:
                raise ValueError("light_entity_missing")
            matches = [d for d in devices if d["id"].replace("-", "") == entities[0]["unique_id"]
                       and d.get("type", "").startswith("devices.types.light")]
            if len(matches) != 1:
                raise ValueError("light_mapping_unverified")
            lights[key] = matches[0]["id"]
        response = await session.get("https://iot.quasar.yandex.ru/m/user/scenarios")
        scenarios = [s for s in (await response.json())["scenarios"] if s.get("name") == "ХА " + speaker["id"]]
        if len(scenarios) != 1:
            raise ValueError("scenario_missing")
        config = {"bridge_token": bridges[0]["data"]["token"],
                  "x_token": yandex_entries[0]["data"]["x_token"], "speaker_id": speaker["id"],
                  "scenario_id": scenarios[0]["id"], "lights": lights}
        return config


async def export(destination):
    config = await build_config()
    if destination == "--check":
        from bridge import Cloud
        from vendor.yandex_session import YandexSession
        async with aiohttp.ClientSession() as client:
            session = YandexSession(client, x_token=config["x_token"])
            if not await session.refresh_cookies():
                raise ValueError("login_needed")
            await Cloud(session, config).verify()
        print("cloud_config_verified; no credentials exported and no commands sent")
        return
    # Refuse overwrite and refuse paths intended for public /local hosting.
    destination = Path(destination)
    if "www" in destination.parts or destination.suffix != ".json":
        raise ValueError("private_destination_required")
    fd = os.open(destination, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as output:
        json.dump(config, output)
    print("private_config_saved; keep offline and never paste into chat")


if __name__ == "__main__":
    import logging
    logging.disable(logging.CRITICAL)
    try:
        asyncio.run(export(sys.argv[1]))
    except Exception:
        print("export_failed; no credentials printed")
        raise SystemExit(1)
