"""Named MC3000 profiles, persisted by Home Assistant and applied over BLE."""

from __future__ import annotations

import asyncio
import time
import uuid
from contextlib import nullcontext
from copy import deepcopy
from bleak.exc import BleakError

from homeassistant.core import SupportsResponse
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.storage import Store
from skyrc_ble.models import Mc3000Program

from .const import DOMAIN

from .program_validation import (
    validate_program,
    slot_mask,
    CHEMISTRY_CODES,
    NUMBERS,
    MODES_BY_CHEMISTRY,
    CHARGE_VOLTAGE_RANGES_MV,
    DISCHARGE_VOLTAGE_RANGES_MV,
    RESTART_VOLTAGE_RANGES_MV,
    STORAGE_VOLTAGE_RANGES_MV,
    default_program,
)
from .protocol import BatteryType, Mode

# Do not start a program long after the dashboard request, even if a proxy
# finally becomes available. A late upload on its own cannot start a slot.
START_WINDOW_SECONDS = 25.0


def to_wire(program):
    values = dict(program)
    values["battery_type"] = BatteryType[values["battery_type"].upper()]
    values["operation"] = Mode[values["operation"].upper()]
    return Mc3000Program(**values)


class ProgramLibrary:
    def __init__(self, hass, entry, coordinator):
        self.hass, self.coordinator = hass, coordinator
        self.store = Store(hass, 1, f"{DOMAIN}_{entry.entry_id}_programs")
        self.profiles = {}
        self.selected = {}
        self.applied = {}
        self.revision = 0
        self.lock = asyncio.Lock()
        self.listeners = set()
        self._saved = {"profiles": {}, "selected": {}, "revision": 0}

    async def load(self):
        data = await self.store.async_load() or {}
        self.profiles = data.get("profiles", {})
        self.selected = data.get("selected", {})
        self.revision = data.get("revision", 0)
        self._saved = deepcopy(
            {
                "profiles": self.profiles,
                "selected": self.selected,
                "revision": self.revision,
            }
        )

    def snapshot(self):
        return {
            "profiles": deepcopy(list(self.profiles.values())),
            "selected": dict(self.selected),
            "revision": self.revision,
            "applied": {str(k): v[0] for k, v in self.applied.items()},
        }

    def changed(self):
        for listener in tuple(self.listeners):
            listener()

    async def persist(self):
        data = deepcopy(
            {
                "profiles": self.profiles,
                "selected": self.selected,
                "revision": self.revision + 1,
            }
        )
        try:
            await self.store.async_save(data)
        except Exception:
            self.profiles = deepcopy(self._saved["profiles"])
            self.selected = deepcopy(self._saved["selected"])
            self.revision = self._saved["revision"]
            raise
        self._saved = data
        self.revision = data["revision"]
        self.changed()

    async def save(self, call):
        data = call.data
        name = str(data.get("name", "")).strip()
        if not name or len(name) > 60:
            raise HomeAssistantError("The program name must contain 1–60 characters")
        try:
            program = validate_program(data.get("program"))
        except ValueError as err:
            raise HomeAssistantError(str(err)) from err
        async with self.lock:
            profile_id = data.get("profile_id") or uuid.uuid4().hex
            if data.get("profile_id") and profile_id not in self.profiles:
                raise HomeAssistantError("This program has already been deleted")
            if data.get("revision", self.revision) != self.revision:
                raise HomeAssistantError(
                    "The program library has changed. Refresh the page"
                )
            if any(
                p["name"].casefold() == name.casefold() and p["id"] != profile_id
                for p in self.profiles.values()
            ):
                raise HomeAssistantError("A program with this name already exists")
            if len(self.profiles) >= 100 and profile_id not in self.profiles:
                raise HomeAssistantError("The limit of 100 programs has been reached")
            self.profiles[profile_id] = {
                "id": profile_id,
                "name": name,
                "program": program,
            }
            await self.persist()
            return {"profile_id": profile_id}

    async def delete(self, call):
        async with self.lock:
            profile_id = call.data["profile_id"]
            if profile_id not in self.profiles:
                raise HomeAssistantError("Program not found")
            self.profiles.pop(profile_id)
            self.selected = {k: v for k, v in self.selected.items() if v != profile_id}
            await self.persist()

    async def select(self, call):
        async with self.lock:
            slot, profile_id = int(call.data["slot"]), call.data["profile_id"]
            if slot not in range(1, 5) or profile_id not in self.profiles:
                raise HomeAssistantError("Select a slot and a saved program")
            self.selected[str(slot)] = profile_id
            await self.persist()

    async def apply(self, call):
        slots = call.data.get("slots") or [call.data.get("slot")]
        if (
            not isinstance(slots, list)
            or not slots
            or any(type(s) is not int or s not in range(1, 5) for s in slots)
        ):
            raise HomeAssistantError("Select slots 1–4")
        profile_id = call.data.get("profile_id") or self.selected.get(str(slots[0]))
        profile = deepcopy(self.profiles.get(profile_id))
        if profile is None:
            raise HomeAssistantError("Save and select a program first")
        program = validate_program(profile["program"])
        confirmation = call.data.get("confirmed_chemistry")
        start = call.data.get("start", False)
        revision = call.data.get("revision")
        if revision is not None and revision != self.revision:
            raise HomeAssistantError(
                "The program library has changed. Refresh the page"
            )
        if confirmation is not None and (
            confirmation != program["battery_type"] or not call.data.get("profile_id")
        ):
            raise HomeAssistantError("Confirm the chemistry of the selected profile")
        if call.data.get("validate_only", False):
            return {"valid": True, "profile": profile, "slots": slots}
        if start and not confirmation:
            raise HomeAssistantError(
                "Confirm the cell chemistry before applying and starting"
            )
        return await self.apply_program(
            program,
            slots,
            profile["name"],
            profile_id,
            confirmed=confirmation,
            start=start,
            revision=revision,
            context=getattr(call, "context", None),
        )

    async def _preflight(self, charger, slots, program, confirmed, start):
        await charger.update()
        if not charger.is_connected or not charger.state:
            # skyrc-ble can return normally when the link drops mid-poll.
            raise BleakError("No fresh connection to the charger")
        previous = {}
        for slot in slots:
            state = charger.state.channels[slot - 1]
            if state is None or int(state.status) not in (0, 4):
                raise HomeAssistantError(
                    f"Slot {slot}: stop the program and resolve any charger errors first"
                )
            self.coordinator._reported_program(state, slot)
            expected = self.coordinator._expected_chemistry(slot)
            if not confirmed and expected not in ("any", program["battery_type"]):
                raise HomeAssistantError(
                    f"Slot {slot}: the selected program does not match the expected chemistry"
                )
            previous[slot] = expected
        if start:
            self.coordinator._check_start_cells(charger.state.channels, slots, program)
        return previous

    @staticmethod
    async def _upload(charger, slots, program):
        # A redundant stop can cause an idle MC3000 to ignore the following
        # upload. This also applies after a reconnect and a new preflight.
        reset = [
            slot for slot in slots if int(charger.state.channels[slot - 1].status) == 4
        ]
        for slot in reset:
            # FE/0F is a display reset on some firmware.
            await charger.stop_charge(slot - 1)
        if reset:
            await asyncio.sleep(1.5)
        await charger.write_program_multi(slot_mask(slots), to_wire(program))
        return bool(reset)

    @staticmethod
    def _check_deadline(deadline):
        if deadline is not None and time.monotonic() >= deadline:
            raise HomeAssistantError(
                "Start request expired before the profile was confirmed",
                translation_domain=DOMAIN,
                translation_key="profile_start_expired",
            )

    async def _send_profile(self, slots, program, confirmed, start, deadline):
        """Recover one interrupted preflight or write. Never replay a start."""
        previous = None
        for attempt in range(2):
            self._check_deadline(deadline)
            try:
                charger = (
                    await self.coordinator._connected_charger_locked()
                    if attempt
                    else await self.coordinator._ensure_charger()
                )
                self._check_deadline(deadline)
                checked_at = time.monotonic()
                current = await self._preflight(
                    charger, slots, program, confirmed, start
                )
                if previous is not None and current != previous:
                    raise HomeAssistantError("Expected chemistry changed during upload")
                self._check_deadline(deadline)
                if previous is None:
                    previous = current
                    for slot in slots:
                        self.applied.pop(slot, None)
                    self.changed()
                reset = await self._upload(charger, slots, program)
                if not charger.is_connected:
                    raise BleakError("Connection lost after upload")
            except BleakError as err:
                if not attempt:
                    continue
                if previous is None:
                    raise HomeAssistantError(
                        "Could not read all slots. No program was sent",
                        translation_domain=DOMAIN,
                        translation_key="profile_read_failed",
                    ) from err
                target = ", ".join(map(str, slots))
                raise HomeAssistantError(
                    f"Slot {target}: program upload was not confirmed. No start was sent",
                    translation_domain=DOMAIN,
                    translation_key="profile_not_confirmed",
                    translation_placeholders={"slots": target},
                ) from err
            return charger, previous, None if reset else checked_at

    async def apply_program(
        self,
        program,
        slots,
        name,
        profile_id=None,
        *,
        confirmed=None,
        start=False,
        revision=None,
        context=None,
    ):
        deadline = time.monotonic() + START_WINDOW_SECONDS if start else None
        slots = list(dict.fromkeys(slots))
        if not slots or any(type(s) is not int or s not in range(1, 5) for s in slots):
            raise HomeAssistantError("Select slots 1–4")
        program = validate_program(program)
        if (start or confirmed is not None) and confirmed != program["battery_type"]:
            raise HomeAssistantError("Confirm the cell chemistry before applying")
        quality = getattr(self.coordinator, "quality", None)
        reservation = (
            quality.manual_control(slots, "apply") if quality else nullcontext()
        )
        # A queued request must still refer to the profile the user reviewed.
        # Hold all three locks through persistence and optional verified start.
        async with reservation, self.coordinator.control_lock, self.lock:
            self._check_deadline(deadline)
            if (revision is not None and revision != self.revision) or (
                profile_id
                and self.profiles.get(profile_id)
                != {"id": profile_id, "name": name, "program": program}
            ):
                raise HomeAssistantError(
                    "The program library has changed. Refresh the page"
                )
            charger, previous, checked_at = await self._send_profile(
                slots, program, confirmed, start, deadline
            )
            for slot in slots:
                self.applied[slot] = (name, charger, deepcopy(program))
            self.changed()
            if confirmed:
                await self.coordinator._sync_confirmed_chemistry(
                    previous, confirmed, context
                )
            if profile_id:
                for slot in slots:
                    self.selected[str(slot)] = profile_id
                await self.persist()
            if start:
                await self.coordinator._start_slots_locked(
                    slots,
                    charger,
                    uploaded=program,
                    deadline=deadline,
                    preflight_started=checked_at,
                )
        if not start:
            await self.coordinator.async_request_refresh()
        return {"sent": True, "slots": slots, "started": start}


def profile_service_schemas():
    import voluptuous as vol

    slot = vol.All(int, vol.Range(min=1, max=4))
    identifier = vol.All(str, vol.Length(min=1, max=64))
    return {
        "save_profile": vol.Schema(
            {
                vol.Required("name"): str,
                vol.Required("program"): dict,
                vol.Optional("profile_id"): identifier,
                vol.Optional("revision"): vol.All(int, vol.Range(min=0)),
            }
        ),
        "delete_profile": vol.Schema({vol.Required("profile_id"): identifier}),
        "select_profile": vol.Schema(
            {vol.Required("slot"): slot, vol.Required("profile_id"): identifier}
        ),
        "apply_profile": vol.Schema(
            {
                vol.Optional("profile_id"): identifier,
                vol.Optional("slot"): slot,
                vol.Optional("slots"): [slot],
                vol.Optional("revision"): vol.All(int, vol.Range(min=0)),
                vol.Optional("confirmed_chemistry"): vol.In(CHEMISTRY_CODES),
                vol.Optional("start", default=False): bool,
                vol.Optional("validate_only", default=False): bool,
            }
        ),
    }


async def async_setup_programs(hass, entry, coordinator):
    library = ProgramLibrary(hass, entry, coordinator)
    await library.load()
    coordinator.programs = library
    schemas = profile_service_schemas()
    for name, handler, response in (
        ("save_profile", library.save, True),
        ("delete_profile", library.delete, False),
        ("select_profile", library.select, False),
        ("apply_profile", library.apply, True),
    ):
        hass.services.async_register(
            DOMAIN,
            name,
            handler,
            schema=schemas[name],
            supports_response=SupportsResponse.OPTIONAL
            if response
            else SupportsResponse.NONE,
        )
    return library
