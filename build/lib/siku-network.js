"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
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
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var siku_network_exports = {};
__export(siku_network_exports, {
  RequestTimeoutError: () => RequestTimeoutError,
  discoverDevices: () => discoverDevices,
  isDiscoverySelfEcho: () => isDiscoverySelfEcho,
  parseDiscoveryResponse: () => parseDiscoveryResponse,
  readDevicePacket: () => readDevicePacket,
  sendWriteOnlyDevicePacket: () => sendWriteOnlyDevicePacket,
  synchronizeRtc: () => synchronizeRtc,
  writeDevicePacket: () => writeDevicePacket
});
module.exports = __toCommonJS(siku_network_exports);
var import_node_buffer = require("node:buffer");
var import_node_dgram = __toESM(require("node:dgram"));
var import_node_os = require("node:os");
var import_promises = require("node:timers/promises");
var import_siku_constants = require("./siku-constants");
var import_siku_protocol = require("./siku-protocol");
var import_siku_time = require("./siku-time");
function closeSocketSafely(socket) {
  socket.removeAllListeners();
  socket.on("error", () => void 0);
  socket.close();
}
function createAbortError() {
  const error = new Error("SIKU network operation aborted");
  error.name = "AbortError";
  return error;
}
function throwIfAborted(signal) {
  if (signal == null ? void 0 : signal.aborted) {
    throw createAbortError();
  }
}
function isAbortError(error) {
  return error instanceof Error && error.name === "AbortError";
}
async function waitWithSignal(promise, signal) {
  if (!signal) {
    return promise;
  }
  const abortSignal = signal;
  throwIfAborted(abortSignal);
  return new Promise((resolve, reject) => {
    function cleanup() {
      abortSignal.removeEventListener("abort", onAbort);
    }
    function onAbort() {
      cleanup();
      reject(createAbortError());
    }
    abortSignal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}
async function waitForDelay(timeoutMs, injectedTimer, signal) {
  if (injectedTimer) {
    await waitWithSignal(Promise.resolve(injectedTimer(timeoutMs)), signal);
    return;
  }
  try {
    await (0, import_promises.setTimeout)(timeoutMs, void 0, signal ? { signal } : void 0);
  } catch (error) {
    if (isAbortError(error)) {
      throw createAbortError();
    }
    throw error;
  }
}
function getLocalIPv4Addresses() {
  const interfaces = (0, import_node_os.networkInterfaces)();
  const localAddresses = /* @__PURE__ */ new Set();
  for (const interfaceEntries of Object.values(interfaces)) {
    for (const entry of interfaceEntries != null ? interfaceEntries : []) {
      if (entry.family === "IPv4") {
        localAddresses.add(entry.address);
      }
    }
  }
  return localAddresses;
}
async function bindSocketWithFallback(preferredPort) {
  const portsToTry = preferredPort === 0 ? [0] : [preferredPort, 0];
  for (const port of portsToTry) {
    const socket = import_node_dgram.default.createSocket({ type: "udp4", reuseAddr: true });
    try {
      await new Promise((resolve, reject) => {
        function onListening() {
          socket.off("error", onError);
          resolve();
        }
        function onError(error) {
          socket.off("listening", onListening);
          reject(error);
        }
        socket.once("error", onError);
        socket.once("listening", onListening);
        socket.bind(port);
      });
      return socket;
    } catch {
      socket.close();
      if (port === 0) {
        throw new Error("Unable to bind UDP socket for discovery");
      }
    }
  }
  throw new Error("Unable to bind UDP socket for discovery");
}
async function bindRequestSocket(localPort) {
  const socket = import_node_dgram.default.createSocket({ type: "udp4", reuseAddr: true });
  await new Promise((resolve, reject) => {
    function onListening() {
      socket.off("error", onError);
      resolve();
    }
    function onError(error) {
      socket.off("listening", onListening);
      reject(error);
    }
    socket.once("error", onError);
    socket.once("listening", onListening);
    socket.bind(localPort);
  }).catch((error) => {
    socket.close();
    throw new Error(`Unable to bind UDP request socket to local port ${localPort}: ${error.message}`);
  });
  return socket;
}
async function requestOnce(host, port, payload, timeoutMs, localPort, responseWindow, bindRequest = bindRequestSocket, signal) {
  throwIfAborted(signal);
  const socket = await bindRequest(localPort);
  return new Promise((resolve, reject) => {
    var _a;
    let finished = false;
    const deadline = performance.now() + timeoutMs;
    const timeoutHandle = setTimeout(onTimeout, timeoutMs);
    (_a = timeoutHandle.unref) == null ? void 0 : _a.call(timeoutHandle);
    const cleanup = () => {
      if (finished) {
        return false;
      }
      finished = true;
      clearTimeout(timeoutHandle);
      signal == null ? void 0 : signal.removeEventListener("abort", onAbort);
      closeSocketSafely(socket);
      return true;
    };
    const fail = (error) => {
      if (cleanup()) {
        reject(error);
      }
    };
    const finish = (result) => {
      if (!cleanup()) {
        return;
      }
      if (!(result instanceof Error)) {
        resolve(result);
      } else if (responseWindow.incompleteEcho) {
        resolve(responseWindow.incompleteEcho);
      } else {
        result.message += responseWindow.discardSummary;
        reject(result);
      }
    };
    function onTimeout() {
      finish(new RequestTimeoutError(`UDP request to ${host}:${port} timed out after ${timeoutMs} ms`));
    }
    function onAbort() {
      fail(createAbortError());
    }
    if (signal == null ? void 0 : signal.aborted) {
      onAbort();
      return;
    }
    signal == null ? void 0 : signal.addEventListener("abort", onAbort, { once: true });
    socket.on("error", fail);
    socket.on("message", (message, remoteInfo) => {
      if (performance.now() >= deadline) {
        onTimeout();
        return;
      }
      const packet = responseWindow.accept(message, remoteInfo);
      if (packet) {
        finish(packet);
      }
    });
    try {
      socket.send(payload, port, host, (error) => {
        if (error) {
          fail(error);
        }
      });
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
async function sendOnce(host, port, payload, localPort = port, bindRequest = bindRequestSocket, signal) {
  throwIfAborted(signal);
  const socket = await bindRequest(localPort);
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = (error) => {
      if (finished) {
        return;
      }
      finished = true;
      signal == null ? void 0 : signal.removeEventListener("abort", onAbort);
      closeSocketSafely(socket);
      error ? reject(error) : resolve();
    };
    function onAbort() {
      finish(createAbortError());
    }
    if (signal == null ? void 0 : signal.aborted) {
      onAbort();
      return;
    }
    signal == null ? void 0 : signal.addEventListener("abort", onAbort, { once: true });
    socket.on("error", finish);
    socket.send(payload, port, host, (error) => finish(error != null ? error : void 0));
  });
}
function getParameterCounts(parameters) {
  var _a;
  const counts = /* @__PURE__ */ new Map();
  for (const parameter of parameters) {
    counts.set(parameter, ((_a = counts.get(parameter)) != null ? _a : 0) + 1);
  }
  return counts;
}
function validateResponseDeviceId(bytes, expectedDeviceId, host) {
  if (!(0, import_node_buffer.isAscii)(bytes) || (0, import_siku_protocol.decodeAscii)(bytes).toUpperCase() !== expectedDeviceId.toUpperCase()) {
    throw new Error(`Device ID mismatch in response from ${host}`);
  }
}
function parseCorrelatedResponse(message, host, expectedDeviceId, expectedCounts) {
  const packet = (0, import_siku_protocol.parsePacket)(message, { unicastResponse: true });
  if (!packet.checksumValid) {
    throw new Error(`Invalid checksum in response from ${host}`);
  }
  validateResponseDeviceId(packet.deviceIdBytes, expectedDeviceId, host);
  const remaining = new Map(expectedCounts);
  for (const { parameter, value, unsupported } of packet.entries) {
    if (!unsupported && parameter === import_siku_constants.SIKU_PARAMETER_DEVICE_ID) {
      validateResponseDeviceId(value, expectedDeviceId, host);
    }
    const count = remaining.get(parameter);
    if (count === void 0) {
      throw new Error(
        `Response from ${host} contains unexpected parameter 0x${parameter.toString(16).padStart(4, "0")}`
      );
    }
    if (count === 1) {
      remaining.delete(parameter);
    } else {
      remaining.set(parameter, count - 1);
    }
  }
  const [missing] = remaining.keys();
  if (missing !== void 0) {
    throw new Error(`Response from ${host} is missing parameter 0x${missing.toString(16).padStart(4, "0")}`);
  }
  return packet;
}
function createResponseWindow(host, port, operation, parseResponse) {
  let discarded = 0;
  let lastRejection;
  let incompleteEcho;
  const discard = (reason) => {
    discarded++;
    lastRejection = reason;
    return void 0;
  };
  const parse = (message, canWait) => {
    const packet = parseResponse(message);
    const empty = packet.entries.find((entry) => !entry.unsupported && entry.value.length === 0);
    if (!empty) {
      return packet;
    }
    if (operation === import_siku_constants.SikuFunction.ReadWrite) {
      if (!canWait) {
        return packet;
      }
      incompleteEcho = packet;
    }
    throw new Error(`Empty value for parameter 0x${empty.parameter.toString(16).padStart(4, "0")} from ${host}`);
  };
  return {
    accept(message, remoteInfo) {
      if (remoteInfo.address !== host || remoteInfo.port !== port) {
        return discard(`Unexpected UDP source ${remoteInfo.address}:${remoteInfo.port}`);
      }
      try {
        return parse(message, true);
      } catch (error) {
        return discard(error instanceof Error ? error.message : String(error));
      }
    },
    parseSingle(message) {
      return parse(message, false);
    },
    get incompleteEcho() {
      return incompleteEcho;
    },
    get discardSummary() {
      return lastRejection ? `; discarded ${discarded} response(s), last: ${lastRejection}` : "";
    }
  };
}
async function executeRequestWithRetries(options, operation, payload, dependencies) {
  const {
    host,
    port = import_siku_constants.SIKU_DEFAULT_PORT,
    localPort = port,
    timeoutMs = import_siku_constants.SIKU_REQUEST_TIMEOUT_MS,
    retryDelaysMs = import_siku_constants.SIKU_REQUEST_RETRY_DELAYS_MS,
    deviceId,
    signal
  } = options;
  const expectedCounts = getParameterCounts(options.parameters.map((entry) => entry.parameter));
  const responseWindow = createResponseWindow(
    host,
    port,
    operation,
    (message) => parseCorrelatedResponse(message, host, deviceId, expectedCounts)
  );
  let lastError;
  for (const retryDelay of retryDelaysMs) {
    try {
      throwIfAborted(signal);
      if (retryDelay > 0) {
        await waitForDelay(retryDelay, dependencies.timer, signal);
      }
      if (dependencies.requestOnce) {
        const message = await dependencies.requestOnce(host, port, payload, timeoutMs, localPort, signal);
        return responseWindow.parseSingle(message);
      }
      return await requestOnce(
        host,
        port,
        payload,
        timeoutMs,
        localPort,
        responseWindow,
        dependencies.bindRequestSocket,
        signal
      );
    } catch (error) {
      if (isAbortError(error) || responseWindow.incompleteEcho) {
        throw error;
      }
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  throw lastError != null ? lastError : new Error(`Unable to communicate with ${host}`);
}
function normalizeWriteValue(value) {
  if (Buffer.isBuffer(value)) {
    return Buffer.from(value);
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value);
  }
  return Buffer.from(value);
}
class RequestTimeoutError extends Error {
}
class RtcTimeEchoMismatch extends Error {
}
function validateWriteEcho(packet, parameters, host) {
  var _a;
  const remaining = new Set(packet.entries);
  for (const parameter of parameters) {
    const expectedValue = normalizeWriteValue(parameter.value);
    const candidates = [...remaining].filter((entry2) => entry2.parameter === parameter.parameter);
    const entry = (_a = candidates.find((candidate) => candidate.value.equals(expectedValue))) != null ? _a : candidates[0];
    if (!entry) {
      throw new Error(
        `Write response from ${host} does not contain parameter 0x${parameter.parameter.toString(16).padStart(4, "0")}`
      );
    }
    if (entry.unsupported) {
      throw new Error(
        `Write response from ${host} marked parameter 0x${parameter.parameter.toString(16).padStart(4, "0")} as unsupported`
      );
    }
    remaining.delete(entry);
    if (!entry.value.equals(expectedValue)) {
      const EchoError = parameter.parameter === import_siku_constants.SIKU_PARAMETER_RTC_TIME ? RtcTimeEchoMismatch : Error;
      throw new EchoError(
        `Write response mismatch for parameter 0x${parameter.parameter.toString(16).padStart(4, "0")} from ${host}`
      );
    }
  }
}
function isDiscoverySelfEcho(message, remoteInfo, localAddresses, boundPort, discoveryPacket) {
  if (message.equals(discoveryPacket)) {
    return true;
  }
  return localAddresses.has(remoteInfo.address) && remoteInfo.port === boundPort;
}
function parseDiscoveryResponse(message, remoteInfo, receivedAt = /* @__PURE__ */ new Date()) {
  var _a;
  let parsed;
  try {
    parsed = (0, import_siku_protocol.parsePacket)(message);
  } catch {
    return null;
  }
  if (!parsed.checksumValid || parsed.functionCode !== import_siku_constants.SikuFunction.Response) {
    return null;
  }
  const idEntry = parsed.entries.find((entry) => entry.parameter === import_siku_constants.SIKU_PARAMETER_DEVICE_ID && !entry.unsupported);
  const deviceTypeEntry = parsed.entries.find(
    (entry) => entry.parameter === import_siku_constants.SIKU_PARAMETER_DEVICE_TYPE && !entry.unsupported
  );
  const deviceId = (0, import_siku_protocol.decodeAscii)((_a = idEntry == null ? void 0 : idEntry.value) != null ? _a : parsed.deviceIdBytes).toUpperCase();
  if (!/^[0-9A-F]{16}$/u.test(deviceId)) {
    return null;
  }
  return {
    host: remoteInfo.address,
    port: remoteInfo.port,
    deviceId,
    deviceTypeCode: deviceTypeEntry ? (0, import_siku_protocol.decodeUnsignedLE)(deviceTypeEntry.value) : null,
    deviceTypeHex: deviceTypeEntry ? (0, import_siku_protocol.toHex)(deviceTypeEntry.value) : null,
    receivedAt: receivedAt.toISOString()
  };
}
async function readDevicePacket(options, dependencies = {}) {
  const payload = (0, import_siku_protocol.buildReadPacket)(options.deviceId, options.password, options.parameters);
  return executeRequestWithRetries(options, import_siku_constants.SikuFunction.Read, payload, dependencies);
}
async function writeDevicePacket(options, dependencies = {}) {
  const payload = (0, import_siku_protocol.buildWritePacket)(options.deviceId, options.password, import_siku_constants.SikuFunction.ReadWrite, options.parameters);
  const packet = await executeRequestWithRetries(options, import_siku_constants.SikuFunction.ReadWrite, payload, dependencies);
  validateWriteEcho(packet, options.parameters, options.host);
  return packet;
}
async function synchronizeRtc(options, dependencies = {}, now = () => /* @__PURE__ */ new Date()) {
  const target = now();
  try {
    await writeDevicePacket(
      {
        ...options,
        // Never resend an aging clock value after a lost response.
        retryDelaysMs: [0],
        parameters: [
          { parameter: import_siku_constants.SIKU_PARAMETER_RTC_TIME, value: (0, import_siku_time.encodeRtcTime)(target) },
          { parameter: import_siku_constants.SIKU_PARAMETER_RTC_CALENDAR, value: (0, import_siku_time.encodeRtcCalendar)(target) }
        ]
      },
      dependencies
    );
  } catch (error) {
    if (!(error instanceof RtcTimeEchoMismatch || error instanceof RequestTimeoutError)) {
      throw error;
    }
    const packet = await readDevicePacket(
      {
        ...options,
        retryDelaysMs: [0],
        // An old RTC write echo cannot satisfy this extra read-only field.
        parameters: [...import_siku_constants.SIKU_TIME_CHECK_PARAMETERS, import_siku_constants.SIKU_PARAMETER_POWER].map((parameter) => ({ parameter }))
      },
      dependencies
    );
    const snapshot = (0, import_siku_time.decodeRtcSnapshot)(packet);
    const reference = now();
    if (!snapshot.calendarValue.equals((0, import_siku_time.encodeRtcCalendar)(reference)) || Math.abs((0, import_siku_time.clockDifferenceMs)(snapshot.deviceDate, reference)) > 2e3) {
      throw error;
    }
  }
  return target;
}
async function sendWriteOnlyDevicePacket(options, dependencies = {}) {
  var _a, _b, _c;
  const port = (_a = options.port) != null ? _a : import_siku_constants.SIKU_DEFAULT_PORT;
  const localPort = (_b = options.localPort) != null ? _b : port;
  const payload = (0, import_siku_protocol.buildWritePacket)(options.deviceId, options.password, import_siku_constants.SikuFunction.Write, options.parameters);
  const send = (_c = dependencies.sendOnce) != null ? _c : ((targetHost, targetPort, requestPayload, requestLocalPort, requestSignal) => sendOnce(
    targetHost,
    targetPort,
    requestPayload,
    requestLocalPort,
    dependencies.bindRequestSocket,
    requestSignal
  ));
  await send(options.host, port, payload, localPort, options.signal);
}
async function discoverDevices(options, dependencies = {}) {
  var _a, _b, _c, _d, _e, _f;
  const bind = (_a = dependencies.bindSocketWithFallback) != null ? _a : bindSocketWithFallback;
  const now = (_b = dependencies.now) != null ? _b : (() => /* @__PURE__ */ new Date());
  const localAddresses = ((_c = dependencies.getLocalIPv4Addresses) != null ? _c : getLocalIPv4Addresses)();
  throwIfAborted(options.signal);
  const socket = await bind((_d = options.preferredBindPort) != null ? _d : import_siku_constants.SIKU_DEFAULT_PORT);
  const discoveryPasswords = Array.from(
    new Set(((_e = options.passwords) == null ? void 0 : _e.length) ? options.passwords : [(_f = options.password) != null ? _f : import_siku_constants.SIKU_DEFAULT_PASSWORD])
  ).slice(0, import_siku_constants.SIKU_DISCOVERY_MAX_PASSWORDS);
  const discoveryPackets = discoveryPasswords.map((password) => (0, import_siku_protocol.buildDiscoveryPacket)(password));
  try {
    throwIfAborted(options.signal);
    socket.setBroadcast(true);
    const devices = /* @__PURE__ */ new Map();
    socket.on("message", (message, remoteInfo) => {
      if (discoveryPackets.some(
        (discoveryPacket) => isDiscoverySelfEcho(message, remoteInfo, localAddresses, socket.address().port, discoveryPacket)
      )) {
        return;
      }
      try {
        const device = parseDiscoveryResponse(message, remoteInfo, now());
        if (!device) {
          return;
        }
        devices.set(device.deviceId, device);
      } catch {
      }
    });
    const socketError = new Promise((_resolve, reject) => {
      socket.on("error", reject);
    });
    const discoveryWindow = (async () => {
      var _a2;
      await Promise.all(
        discoveryPackets.map(
          (discoveryPacket) => new Promise((resolve, reject) => {
            var _a3;
            socket.send(
              discoveryPacket,
              (_a3 = options.port) != null ? _a3 : import_siku_constants.SIKU_DEFAULT_PORT,
              options.broadcastAddress,
              (error) => error ? reject(error) : resolve()
            );
          })
        )
      );
      await waitForDelay((_a2 = options.timeoutMs) != null ? _a2 : import_siku_constants.SIKU_DISCOVERY_TIMEOUT_MS, dependencies.timer, options.signal);
    })();
    await waitWithSignal(Promise.race([discoveryWindow, socketError]), options.signal);
    return Array.from(devices.values()).sort((left, right) => left.deviceId.localeCompare(right.deviceId));
  } finally {
    closeSocketSafely(socket);
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  RequestTimeoutError,
  discoverDevices,
  isDiscoverySelfEcho,
  parseDiscoveryResponse,
  readDevicePacket,
  sendWriteOnlyDevicePacket,
  synchronizeRtc,
  writeDevicePacket
});
//# sourceMappingURL=siku-network.js.map
