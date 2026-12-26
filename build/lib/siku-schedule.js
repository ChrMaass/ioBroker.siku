"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var siku_schedule_exports = {};
__export(siku_schedule_exports, {
  SIKU_SCHEDULE_STATE_DEFINITIONS: () => SIKU_SCHEDULE_STATE_DEFINITIONS,
  SIKU_SCHEDULE_WRITABLE_STATE_IDS: () => SIKU_SCHEDULE_WRITABLE_STATE_IDS,
  SikuScheduleWriter: () => SikuScheduleWriter,
  buildScheduleReadRequestChunks: () => buildScheduleReadRequestChunks,
  buildScheduleReadRequests: () => buildScheduleReadRequests,
  decodeScheduleUpdates: () => decodeScheduleUpdates,
  getScheduleDayDefinitions: () => getScheduleDayDefinitions,
  getScheduleStateDefinition: () => getScheduleStateDefinition,
  getScheduleStateDefinitions: () => getScheduleStateDefinitions,
  isScheduleStateId: () => isScheduleStateId,
  readCompleteSchedulePackets: () => readCompleteSchedulePackets,
  shouldRefreshSchedule: () => shouldRefreshSchedule
});
module.exports = __toCommonJS(siku_schedule_exports);
var import_node_crypto = require("node:crypto");
var import_siku_constants = require("./siku-constants");
const SCHEDULE_FIELDS = {
  speed: { offset: 2, max: 3, name: "Schedule speed" },
  endHour: { offset: 5, max: 23, name: "Schedule end hour" },
  endMinute: { offset: 4, max: 59, name: "Schedule end minute" }
};
const SIKU_SCHEDULE_DAYS = [
  { key: "monday", number: 1, name: "Monday" },
  { key: "tuesday", number: 2, name: "Tuesday" },
  { key: "wednesday", number: 3, name: "Wednesday" },
  { key: "thursday", number: 4, name: "Thursday" },
  { key: "friday", number: 5, name: "Friday" },
  { key: "saturday", number: 6, name: "Saturday" },
  { key: "sunday", number: 7, name: "Sunday" }
];
const SIKU_SCHEDULE_PERIODS = [1, 2, 3, 4];
const CONFIRMATION_VARIANTS = SIKU_SCHEDULE_PERIODS.length ** (SIKU_SCHEDULE_DAYS.length - 1);
function buildScheduleStateDefinitions() {
  const definitions = [];
  for (const day of SIKU_SCHEDULE_DAYS) {
    for (const periodNumber of SIKU_SCHEDULE_PERIODS) {
      const baseRelativeId = `schedule.${day.key}.p${periodNumber}`;
      definitions.push(
        {
          relativeId: `${baseRelativeId}.speed`,
          dayKey: day.key,
          dayNumber: day.number,
          periodNumber,
          field: "speed",
          common: {
            name: `${day.name} Period ${periodNumber} - Fan speed`,
            role: "level.speed",
            type: "number",
            read: true,
            write: true,
            min: 0,
            max: SCHEDULE_FIELDS.speed.max,
            def: 0
          }
        },
        {
          relativeId: `${baseRelativeId}.endHour`,
          dayKey: day.key,
          dayNumber: day.number,
          periodNumber,
          field: "endHour",
          common: {
            name: `${day.name} Period ${periodNumber} - End hour`,
            role: "level",
            type: "number",
            read: true,
            write: true,
            min: 0,
            max: SCHEDULE_FIELDS.endHour.max,
            def: 0
          }
        },
        {
          relativeId: `${baseRelativeId}.endMinute`,
          dayKey: day.key,
          dayNumber: day.number,
          periodNumber,
          field: "endMinute",
          common: {
            name: `${day.name} Period ${periodNumber} - End minute`,
            role: "level",
            type: "number",
            read: true,
            write: true,
            min: 0,
            max: SCHEDULE_FIELDS.endMinute.max,
            def: 0
          }
        }
      );
    }
  }
  return definitions;
}
const SIKU_SCHEDULE_STATE_DEFINITIONS_INTERNAL = buildScheduleStateDefinitions();
const SIKU_SCHEDULE_STATE_DEFINITION_MAP = new Map(
  SIKU_SCHEDULE_STATE_DEFINITIONS_INTERNAL.map((definition) => [definition.relativeId, definition])
);
function getScheduleDayByNumber(dayNumber) {
  return SIKU_SCHEDULE_DAYS.find((day) => day.number === dayNumber);
}
function validateScheduleInteger(value, field) {
  const { max, name } = SCHEDULE_FIELDS[field];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    throw new Error(`${name} must be an integer between 0 and ${max}`);
  }
  return value;
}
const SIKU_SCHEDULE_STATE_DEFINITIONS = SIKU_SCHEDULE_STATE_DEFINITIONS_INTERNAL;
const SIKU_SCHEDULE_WRITABLE_STATE_IDS = SIKU_SCHEDULE_STATE_DEFINITIONS_INTERNAL.map(
  (definition) => definition.relativeId
);
function getScheduleStateDefinition(relativeId) {
  return SIKU_SCHEDULE_STATE_DEFINITION_MAP.get(relativeId);
}
function getScheduleStateDefinitions() {
  return [...SIKU_SCHEDULE_STATE_DEFINITIONS_INTERNAL];
}
function getScheduleDayDefinitions() {
  return SIKU_SCHEDULE_DAYS.map((day) => ({ key: day.key, name: day.name }));
}
function isScheduleStateId(relativeId) {
  return SIKU_SCHEDULE_STATE_DEFINITION_MAP.has(relativeId);
}
function periodRequest(dayNumber, periodNumber) {
  return {
    parameter: import_siku_constants.SIKU_PARAMETER_SCHEDULE,
    valueSize: 2,
    requestValue: Buffer.from([dayNumber, periodNumber])
  };
}
function buildScheduleReadRequests() {
  return SIKU_SCHEDULE_DAYS.flatMap(
    (day) => SIKU_SCHEDULE_PERIODS.map((periodNumber) => periodRequest(day.number, periodNumber))
  );
}
function buildScheduleReadRequestChunks() {
  const requests = buildScheduleReadRequests();
  return [requests.filter((entry) => entry.requestValue[0] <= 4), requests.filter((entry) => entry.requestValue[0] >= 5)];
}
function validateScheduleEntry(entry) {
  if (entry.parameter !== import_siku_constants.SIKU_PARAMETER_SCHEDULE || entry.unsupported || entry.functionCode !== import_siku_constants.SikuFunction.Response || entry.value.length !== 6) {
    throw new Error("Invalid or unsupported schedule response");
  }
  validateScheduleInteger(entry.value[SCHEDULE_FIELDS.speed.offset], "speed");
  validateScheduleInteger(entry.value[SCHEDULE_FIELDS.endHour.offset], "endHour");
  validateScheduleInteger(entry.value[SCHEDULE_FIELDS.endMinute.offset], "endMinute");
}
function validateScheduleResponse(packet, requests) {
  const missing = new Set(requests.map((request) => request.requestValue.toString("hex")));
  for (const entry of packet.entries) {
    validateScheduleEntry(entry);
    const { value } = entry;
    if (!missing.delete(value.toString("hex", 0, 2))) {
      throw new Error(`Unexpected or duplicate schedule period ${value[0]}/${value[1]}`);
    }
  }
  if (missing.size) {
    throw new Error(`Incomplete schedule response: ${missing.size} missing period(s)`);
  }
}
async function readCompleteSchedulePackets(readChunk) {
  const packets = [];
  for (const parameters of buildScheduleReadRequestChunks()) {
    const packet = await readChunk(parameters);
    validateScheduleResponse(packet, parameters);
    packets.push(packet);
  }
  return packets;
}
function shouldRefreshSchedule(trigger, lastSuccessfulRefreshMs, nowMs) {
  return trigger === "startup" || lastSuccessfulRefreshMs === void 0 || nowMs < lastSuccessfulRefreshMs || nowMs - lastSuccessfulRefreshMs >= import_siku_constants.SIKU_SCHEDULE_REFRESH_INTERVAL_MS;
}
function decodeScheduleUpdates(packet) {
  return packet.entries.flatMap((entry) => {
    validateScheduleEntry(entry);
    const { value } = entry;
    const day = getScheduleDayByNumber(value[0]);
    const periodNumber = value[1];
    if (!day || periodNumber < 1 || periodNumber > 4) {
      throw new Error(`Invalid schedule period ${value[0]}/${periodNumber}`);
    }
    const baseId = `schedule.${day.key}.p${periodNumber}`;
    return [
      { relativeId: `${baseId}.speed`, value: value[SCHEDULE_FIELDS.speed.offset] },
      { relativeId: `${baseId}.endHour`, value: value[SCHEDULE_FIELDS.endHour.offset] },
      { relativeId: `${baseId}.endMinute`, value: value[SCHEDULE_FIELDS.endMinute.offset] }
    ];
  });
}
async function readTargetPeriod(requests, read) {
  const packet = await read(requests);
  validateScheduleResponse(packet, requests);
  const target = requests[0].requestValue;
  return packet.entries.find((entry) => entry.value.subarray(0, 2).equals(target)).value;
}
async function readMatchingPair(target, field, read) {
  const [day, period] = target.requestValue;
  const [a, b, c] = SIKU_SCHEDULE_PERIODS.filter((number) => number !== period);
  const companions = { speed: [a, b], endHour: [b, c], endMinute: [c, a] }[field];
  const selectors = [target, ...companions.map((number) => periodRequest(day, number))];
  let previous;
  for (const count of [1, 2, 3]) {
    const current = await readTargetPeriod(selectors.slice(0, count), read);
    if (previous == null ? void 0 : previous.equals(current)) {
      return Buffer.from(current);
    }
    previous = current;
  }
  throw new Error(`Conflicting schedule responses for period ${day}/${period}; write cancelled`);
}
function periodKey(deviceId, value) {
  return `${deviceId}:${value[0]}/${value[1]}`;
}
function confirmationRequests(target, sequence) {
  const [day, period] = target.requestValue;
  const requests = [target];
  for (const { number } of SIKU_SCHEDULE_DAYS) {
    if (number === day) {
      for (const other of SIKU_SCHEDULE_PERIODS) {
        if (other !== period) {
          requests.push(periodRequest(day, other));
        }
      }
    } else {
      requests.push(periodRequest(number, SIKU_SCHEDULE_PERIODS[sequence % SIKU_SCHEDULE_PERIODS.length]));
      sequence = Math.floor(sequence / SIKU_SCHEDULE_PERIODS.length);
    }
  }
  return requests;
}
class SikuScheduleWriter {
  // A confirmed period can veto a write, never supply bytes for one. In particular,
  // do not use ioBroker defaults (q=32), queued edits or an earlier adapter run.
  references = /* @__PURE__ */ new Map();
  nextConfirmation = /* @__PURE__ */ new Map();
  async readWeek(deviceId, read) {
    const packets = await readCompleteSchedulePackets(read);
    for (const packet of packets) {
      for (const { value } of packet.entries) {
        this.references.set(periodKey(deviceId, value), Buffer.from(value));
      }
    }
    return packets;
  }
  async verifyAgainstDayAndReference(deviceId, target, bytes, read) {
    var _a;
    const sequence = (_a = this.nextConfirmation.get(deviceId)) != null ? _a : (0, import_node_crypto.randomInt)(CONFIRMATION_VARIANTS);
    this.nextConfirmation.set(deviceId, (sequence + 1) % CONFIRMATION_VARIANTS);
    const checked = await readTargetPeriod(confirmationRequests(target, sequence), read);
    const [day, period] = target.requestValue;
    const key = periodKey(deviceId, bytes);
    const last = this.references.get(key);
    if (!checked.equals(bytes)) {
      const reason = last === "unconfirmed" ? " after unconfirmed write" : "";
      throw new Error(`Conflicting schedule responses for period ${day}/${period}${reason}; write cancelled`);
    }
    if (last && last !== "unconfirmed" && !last.equals(checked)) {
      this.references.set(key, Buffer.from(checked));
      throw new Error(`Schedule period ${day}/${period} differs from last confirmed value; write cancelled`);
    }
  }
  async writeField(deviceId, relativeId, value, readPeriod, writePeriod) {
    const definition = getScheduleStateDefinition(relativeId);
    if (!definition) {
      throw new Error(`State ${relativeId} is not a schedule state`);
    }
    const { dayNumber, periodNumber, field } = definition;
    const replacement = validateScheduleInteger(value, field);
    const target = periodRequest(dayNumber, periodNumber);
    const bytes = await readMatchingPair(target, field, readPeriod);
    await this.verifyAgainstDayAndReference(deviceId, target, bytes, readPeriod);
    const key = periodKey(deviceId, bytes);
    bytes[SCHEDULE_FIELDS[field].offset] = replacement;
    this.references.set(key, "unconfirmed");
    const response = await writePeriod({ parameter: import_siku_constants.SIKU_PARAMETER_SCHEDULE, value: bytes });
    validateScheduleResponse(response, [target]);
    if (!response.entries[0].value.equals(bytes)) {
      throw new Error(`Schedule write echo mismatch for period ${dayNumber}/${periodNumber}`);
    }
    this.references.set(key, Buffer.from(bytes));
    return decodeScheduleUpdates(response);
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  SIKU_SCHEDULE_STATE_DEFINITIONS,
  SIKU_SCHEDULE_WRITABLE_STATE_IDS,
  SikuScheduleWriter,
  buildScheduleReadRequestChunks,
  buildScheduleReadRequests,
  decodeScheduleUpdates,
  getScheduleDayDefinitions,
  getScheduleStateDefinition,
  getScheduleStateDefinitions,
  isScheduleStateId,
  readCompleteSchedulePackets,
  shouldRefreshSchedule
});
//# sourceMappingURL=siku-schedule.js.map
