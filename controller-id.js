/*
 * 512 Controller Clinic — Universal USB Controller Identifier (controller-id.js)
 *
 * Strictly READ-ONLY hardware identification for service quotes:
 *   - Never unlocks NVS, writes calibration, flashes memory, or changes controller settings.
 *   - PlayStation (PS4 DualShock 4 V1/V2, PS5 DualSense, PS5 DualSense Edge) via WebHID.
 *   - Microsoft Xbox (and unlisted Microsoft USB PIDs) via read-only WebUSB descriptors
 *     without calling device.open() or claimInterface().
 *
 * Protocol references verified directly against dualshock-tools/dualshock-tools.github.io:
 *   - DS4 (ds4-controller.js):
 *       Report 0xA3 (49B): build date/time, hw_ver_major (0x21), hw_ver_minor (0x23 -> JDM board)
 *       Report 0x81: OEM-compatible response probe (1s timeout; clones ignore/reject)
 *       Report 0x12 (offset 1, 6B little-endian): controller Bluetooth MAC address
 *   - DS5 & Edge (ds5-controller.js, ds5-edge-controller.js):
 *       Report 0x20 (64B): build date/time (1..19), hwinfo uint32 LE (24 -> BDM board)
 *       Test channel 0x80 -> 0x81 (padded to descriptor byte length, 5 polls, overall timeout):
 *         [1, 19]     -> bytes 4..20: 17-char ASCII factory serial (chars 5-6 -> shell color)
 *         [9, 2]      -> bytes 4..9 (little-endian): controller Bluetooth MAC address
 *         [12, 2|4]   -> read-only in-memory finetune query (2 = DualSense, 4 = Edge)
 *         [21, 34, i] -> bytes 21..37: Edge stick module barcode
 *                        NOTE: In ds5-edge-controller.js, getBarcode() stores slot 0 in `r_bc`
 *                        and slot 1 in `l_bc`, returns [l_bc, r_bc], and then getInfo() assigns
 *                        Left = sticks_barcode[1] (slot 0) and Right = sticks_barcode[0] (slot 1).
 *                        unlockModule/lockModule/telemetry also confirm slot 0 = Left, slot 1 = Right.
 *       Report 0x09 (bytes 10..15, little-endian): paired HOST Bluetooth MAC (separate from controller MAC)
 *   - Xbox (WebUSB descriptors):
 *       Reads vendorId, productId, productName, serialNumber, and deviceVersion directly from
 *       the USBDevice object returned by navigator.usb.requestDevice() without opening the device.
 *
 * Concurrency & Hardware-Verification Notes:
 *   - WebHID cannot cancel an in-flight feature report when a timeout fires. After ANY timeout
 *     or unresolved transport error, this script sets channelUnsettled = true, stops all further
 *     queries on that device handle, closes it in finally, and returns partial/unverified data.
 *   - Report-ID leading bytes returned by receiveFeatureReport() and the 63-byte DS5 0x80 payload
 *     fallback should be verified against actual Windows/browser descriptors on physical hardware.
 */
(function (global) {
  'use strict';

  const SONY_VID = 0x054c;
  const MICROSOFT_VID = 0x045e;

  // Overall command deadlines (ms) and polling cap matching dualshock-tools
  const DS5_POLL_ATTEMPTS = 5;
  const DS5_POLL_INTERVAL_MS = 15;
  const DS5_COMMAND_TIMEOUT_MS = 1200;

  // Strictly PS4, PS5 DualSense, and PS5 DualSense Edge (excludes VR2 & unrelated Sony HID devices)
  const SUPPORTED_PLAYSTATION_PIDS = Object.freeze({
    0x05c4: { name: 'Sony DualShock 4 V1 (PS4)', family: 'DS4' },
    0x09cc: { name: 'Sony DualShock 4 V2 (PS4)', family: 'DS4' },
    0x0ce6: { name: 'Sony DualSense (PS5)', family: 'DS5' },
    0x0df2: { name: 'Sony DualSense Edge (PS5)', family: 'DS5_EDGE' }
  });

  // Known Microsoft Xbox USB controller Product IDs
  const KNOWN_XBOX_PIDS = Object.freeze({
    0x028e: 'Xbox 360 Wired Controller',
    0x02d1: 'Xbox One Controller (Model 1537)',
    0x02dd: 'Xbox One Controller w/ 3.5mm Jack (Model 1697)',
    0x02e3: 'Xbox One Elite Wireless Controller Series 1 (Model 1698)',
    0x02ea: 'Xbox One S Wireless Controller (Model 1708)',
    0x0b00: 'Xbox Elite Wireless Controller Series 2 (Model 1797)',
    0x0b0a: 'Xbox Adaptive Controller',
    0x0b12: 'Xbox Series X|S Wireless Controller (Model 1914)',
    0x0b20: 'Xbox Wireless Controller (Model 1914)'
  });

  // Official DualSense / Edge shell color codes (characters 5–6 of the 17-char factory serial)
  const DS5_COLOR_MAP = Object.freeze({
    '00': 'White',
    '01': 'Midnight Black',
    '02': 'Cosmic Red',
    '03': 'Nova Pink',
    '04': 'Galactic Purple',
    '05': 'Starlight Blue',
    '06': 'Grey Camouflage',
    '07': 'Volcanic Red',
    '08': 'Sterling Silver',
    '09': 'Cobalt Blue',
    '10': 'Chroma Teal',
    '11': 'Chroma Indigo',
    '12': 'Chroma Pearl',
    '13': 'HyperPop Techno Red',
    '14': 'HyperPop Remix Green',
    '15': 'HyperPop Rhythm Blue',
    '30': '30th Anniversary',
    'Z1': 'God of War Ragnarok',
    'Z2': 'Spider-Man 2',
    'Z3': 'Astro Bot',
    'Z4': 'Fortnite',
    'Z5': 'Monster Hunter Wilds Limited Edition',
    'Z6': 'The Last of Us',
    'Z7': 'Ghost of Yōtei Gold Limited Edition',
    'Z8': 'Ghost of Yōtei Black Limited Edition',
    'ZA': 'God of War 20th Anniversary',
    'ZB': 'Icon Blue Limited Edition',
    'ZC': 'Astro Bot Joyful Limited Edition',
    'ZD': 'Marathon Limited Edition',
    'ZE': 'Genshin Impact Limited Edition',
    'ZF': '007 First Light Limited Edition',
    'ZH': 'Grand Theft Auto VI Black Limited Edition',
    'ZI': 'Grand Theft Auto VI White Limited Edition',
    'ZJ': "Marvel's Wolverine Battle Yellow Limited Edition",
    'ZK': "Marvel's Wolverine Adamantium Limited Edition",
    'ZM': 'Gran Turismo Limited Edition'
  });

  let isBusy = false;

  /* -------------------------------------------------------------------------
   * Low-Level Utilities
   * ------------------------------------------------------------------------- */

  function makeError(code, message, cause) {
    const err = new Error(message);
    err.code = code;
    if (cause) err.cause = cause;
    return err;
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function withTimeout(promise, timeoutMs, label) {
    const guarded = Promise.resolve(promise);
    // Prevent unhandled rejection if the underlying WebHID promise rejects after timeout/close.
    guarded.catch(() => {});

    if (!timeoutMs || timeoutMs <= 0) {
      throw makeError('TIMEOUT', `${label} timed out`);
    }
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(makeError('TIMEOUT', `${label} timed out after ${timeoutMs}ms`)),
        timeoutMs
      );
    });
    try {
      return await Promise.race([guarded, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  function hex(value, width = 4) {
    return '0x' + (Number(value) >>> 0).toString(16).toUpperCase().padStart(width, '0');
  }

  function sliceBytes(view, start, end) {
    const clampedEnd = Math.min(end, view.byteLength);
    if (clampedEnd <= start) return new Uint8Array(0);
    return new Uint8Array(view.buffer, (view.byteOffset || 0) + start, clampedEnd - start);
  }

  function decodeCleanAscii(uint8) {
    if (!uint8 || uint8.length === 0) return '';
    // Treat unwritten NVRAM buffers (all 0x00 or all 0xFF) as empty
    const hasData = uint8.some(b => b !== 0x00 && b !== 0xff);
    if (!hasData) return '';
    return new TextDecoder('ascii')
      .decode(uint8)
      .replace(/\0/g, '')
      .trim();
  }

  // Sony stores Bluetooth MAC addresses in little-endian (reversed) byte order
  function formatSonyMac(view, startIndex) {
    if (!view || view.byteLength < startIndex + 6) return '';
    const octets = [];
    for (let i = 0; i < 6; i++) {
      const b = view.getUint8(startIndex + (5 - i));
      octets.push(b.toString(16).toUpperCase().padStart(2, '0'));
    }
    const mac = octets.join(':');
    return (mac === '00:00:00:00:00:00' || mac === 'FF:FF:FF:FF:FF:FF') ? '' : mac;
  }

  function hasFeatureReport(device, reportId) {
    const collections = device.collections || [];
    return collections.some(col =>
      (col.featureReports || []).some(r => r.reportId === reportId)
    );
  }

  // Explicit fallback payload lengths (excluding the 1-byte Report ID) used ONLY
  // if a browser/OS fails to populate reportSize/reportCount in device.collections.
  // DS5 / DualSense Edge USB HID Report 0x80 is 64 bytes total (1B ID + 63B payload).
  const VERIFIED_USB_FEATURE_PAYLOAD_LENGTHS = Object.freeze({
    0x80: 63
  });

  // Pad outgoing WebHID feature report payloads to the exact byte length declared
  // by the HID descriptor (required on Windows HID to prevent transfer rejections).
  // Per the WebHID spec, HIDReportInfo.items covers only the payload bytes (excluding
  // the 1-byte Report ID passed as the first argument to sendFeatureReport).
  // For standard 8-bit items this matches BaseController.alloc_req()'s reportCount.
  function allocFeaturePayload(device, reportId, payload = []) {
    let byteLen = 0;
    const collections = device.collections || [];
    for (const col of collections) {
      const fr = (col.featureReports || []).find(r => r.reportId === reportId);
      if (fr && fr.items && fr.items.length > 0) {
        const totalBits = fr.items.reduce(
          (sum, item) => sum + ((item.reportSize || 8) * (item.reportCount || 0)),
          0
        );
        if (totalBits > 0) {
          byteLen = Math.ceil(totalBits / 8);
          break;
        }
      }
    }

    let finalLen = byteLen;
    if (finalLen <= 0) {
      const fallbackLen = VERIFIED_USB_FEATURE_PAYLOAD_LENGTHS[reportId];
      if (!fallbackLen) {
        throw makeError(
          'DESCRIPTOR_LENGTH_UNKNOWN',
          `Cannot determine USB HID feature report payload length for report ${hex(reportId, 2)}.`
        );
      }
      finalLen = Math.max(fallbackLen, payload.length);
    }

    const out = new Uint8Array(finalLen);
    out.set(payload.slice(0, finalLen));
    return out;
  }

  function isOsPermissionError(err) {
    return Boolean(
      err && (err.name === 'SecurityError' || err.name === 'NotAllowedError')
    );
  }

  /* -------------------------------------------------------------------------
   * PlayStation Board & Color Mapping (Validated vs. dualshock-tools)
   * ------------------------------------------------------------------------- */

  function mapDS4Board(hwVerMinor) {
    const a = (hwVerMinor >>> 8) & 0xff;
    if (a === 0x31) return 'JDM-001';
    if (a === 0x43) return 'JDM-011';
    if ((a > 0x80 && a < 0x84) || a === 0x93) return 'JDM-020';
    if (a === 0x54) return 'JDM-030';
    if (a >= 0x64 && a <= 0x74) return 'JDM-040';
    if (a === 0xa4 || a === 0x90 || a === 0xa0) return 'JDM-050';
    if (a === 0xb0) return 'JDM-055 (Possible Scuf Variant)';
    if (a === 0xb4) return 'JDM-055';
    return 'Unknown (HW ' + hex(hwVerMinor, 4) + ')';
  }

  function mapDS5Board(hwInfo) {
    const major = (hwInfo >>> 8) & 0xff;
    const map = {
      0x03: 'BDM-010',
      0x04: 'BDM-020',
      0x05: 'BDM-030',
      0x06: 'BDM-040',
      0x07: 'BDM-050',
      0x08: 'BDM-050',
      0x09: 'BDM-060R',
      0x11: 'BDM-060M',
      0x13: 'BDM-060X'
    };
    return map[major] || 'Unknown (HW ' + hex(hwInfo, 8) + ')';
  }

  function decodeDS5Color(serialNumber) {
    if (!serialNumber || serialNumber.length < 6) return '';
    const code = serialNumber.slice(4, 6).toUpperCase();
    const name = DS5_COLOR_MAP[code];
    return name ? `${name} (Code ${code})` : `Unknown (Code ${code})`;
  }

  /* -------------------------------------------------------------------------
   * PlayStation Readers (WebHID)
   * ------------------------------------------------------------------------- */

  async function readDS4(device, modelMeta) {
    if (!hasFeatureReport(device, 0xa3)) {
      throw makeError(
        'BLUETOOTH_OR_MISSING_REPORT',
        'USB feature report 0xA3 is unavailable. Disconnect Bluetooth and connect with a USB data cable.'
      );
    }

    const viewA3 = await withTimeout(
      device.receiveFeatureReport(0xa3),
      1500,
      'DS4 report 0xA3'
    );
    if (viewA3.byteLength < 49 || viewA3.getUint8(0) !== 0xa3) {
      throw makeError(
        'INVALID_REPORT',
        `Unexpected DS4 report 0xA3 response (${viewA3.byteLength} bytes).`
      );
    }

    // A length > 49 bytes (e.g., OS/descriptor padding) does NOT establish a clone on its own;
    // keep it as a diagnostic warning and still run the 0x81 protocol probe.
    const unexpectedA3Length = viewA3.byteLength !== 49;
    let isClone = false;
    let isUnverified = unexpectedA3Length;
    let channelUnsettled = false;
    let authenticity = unexpectedA3Length
      ? `Unverified (0xA3 report length was ${viewA3.byteLength} bytes; expected 49)`
      : 'Likely genuine Sony OEM (OEM-compatible response)';

    const buildDate = decodeCleanAscii(sliceBytes(viewA3, 1, 0x10));
    const buildTime = decodeCleanAscii(sliceBytes(viewA3, 0x10, 0x20));
    const firmwareBuild = [buildDate, buildTime].filter(Boolean).join(' ');
    const hwVerMajor = viewA3.getUint16(0x21, true);
    const hwVerMinor = viewA3.getUint16(0x23, true);
    const board = mapDS4Board(hwVerMinor);
    const hardwareCode = `${hex(hwVerMajor, 4)}:${hex(hwVerMinor, 4)}`;

    // OEM-compatible DS4 controllers answer report 0x81 immediately.
    // Validate the returned report ID before treating it as OEM-compatible.
    // Any timeout, OS block, or transport error marks the probe Unverified and stops
    // further queries on this device handle (no 0x12 read against an unsettled channel).
    try {
      const view81 = await withTimeout(device.receiveFeatureReport(0x81), 1000, 'DS4 report 0x81');
      if (!view81 || view81.byteLength < 1 || view81.getUint8(0) !== 0x81) {
        isClone = true;
        isUnverified = false;
        authenticity = 'Suspected Clone / 3rd-Party (malformed 0x81 response)';
      } else if (unexpectedA3Length) {
        authenticity = `Unverified (OEM-compatible 0x81 response, but 0xA3 length was ${viewA3.byteLength} bytes instead of 49)`;
      }
    } catch (err) {
      isUnverified = true;
      channelUnsettled = true;
      if (isOsPermissionError(err)) {
        authenticity = 'Unverified (OS blocked 0x81 probe)';
      } else if (err && err.code === 'TIMEOUT') {
        authenticity = 'Unverified (0x81 probe timed out — can occur on clones or with USB/software interference)';
      } else {
        authenticity = 'Unverified (0x81 probe communication error)';
      }
    }

    // Only query report 0x12 (BT MAC) if the 0x81 probe settled cleanly with an OEM-compatible response.
    let btMac = '';
    if (!isClone && !channelUnsettled) {
      try {
        const view12 = await withTimeout(
          device.receiveFeatureReport(0x12),
          1000,
          'DS4 report 0x12'
        );
        if (view12.byteLength >= 7) {
          btMac = formatSonyMac(view12, 1);
        }
      } catch (err) {
        if (!isOsPermissionError(err)) {
          channelUnsettled = true;
        }
      }
    }

    const identificationStatus = (!isClone && !isUnverified && !channelUnsettled && btMac)
      ? 'Read successfully'
      : 'Partially read';

    const note = channelUnsettled && !btMac
      ? 'PS4 board info was read, but further queries stopped after a USB timeout/error to avoid unsettled WebHID responses. Close Steam/DS4Windows or check your USB cable and retry.'
      : 'PS4 USB firmware reports JDM board revision and Bluetooth MAC only (factory serial & shell color are not exposed over USB).';

    return {
      platform: 'PlayStation',
      model: modelMeta.name,
      board: isClone ? `${board} (Unverified)` : board,
      serial: '',
      serialLabel: 'Factory serial number',
      color: '',
      btMac: btMac,
      pairedHostMac: '',
      edgeModules: '',
      authenticity: authenticity,
      isClone: isClone,
      identificationStatus: identificationStatus,
      firmwareBuild: firmwareBuild,
      vendorId: hex(device.vendorId, 4),
      productId: hex(device.productId, 4),
      hardwareCode: hardwareCode,
      source: 'USB / WebHID',
      note: note
    };
  }

  /**
   * Run a read-only DS5 factory test query (SET 0x80 -> poll 0x81 up to 5 attempts)
   * bounded by a single overall deadline so unsupported/clone pads fail fast.
   */
  async function ds5TestCommand(device, cmdDevice, action, payloadLen, overallTimeoutMs = DS5_COMMAND_TIMEOUT_MS) {
    const deadline = Date.now() + overallTimeoutMs;
    const remaining = () => Math.max(0, deadline - Date.now());

    const req = allocFeaturePayload(device, 0x80, [cmdDevice, action]);
    await withTimeout(
      device.sendFeatureReport(0x80, req),
      remaining(),
      `sendFeatureReport(0x80 [${cmdDevice},${action}])`
    );

    for (let attempt = 0; attempt < DS5_POLL_ATTEMPTS; attempt++) {
      const timeLeft = remaining();
      if (timeLeft <= 0) {
        throw makeError('TIMEOUT', `DS5 query [${cmdDevice},${action}] exceeded ${overallTimeoutMs}ms deadline`);
      }
      const view = await withTimeout(
        device.receiveFeatureReport(0x81),
        timeLeft,
        `receiveFeatureReport(0x81 [${cmdDevice},${action}])`
      );
      if (
        view.byteLength >= 4 + payloadLen &&
        view.getUint8(0) === 0x81 &&
        view.getUint8(1) === cmdDevice &&
        view.getUint8(2) === action &&
        view.getUint8(3) === 2
      ) {
        return sliceBytes(view, 4, 4 + payloadLen);
      }
      if (attempt < DS5_POLL_ATTEMPTS - 1 && remaining() > DS5_POLL_INTERVAL_MS) {
        await sleep(DS5_POLL_INTERVAL_MS);
      }
    }
    return null;
  }

  async function readDS5Serial(device) {
    try {
      const data = await ds5TestCommand(device, 1, 19, 17);
      if (!data) {
        return { serial: '', malformedSerial: false, blockedByOs: false, channelUnsettled: false };
      }
      const raw = decodeCleanAscii(data);
      // Sony DualSense / DualSense Edge factory serials are 17 ASCII alphanumeric characters
      // (per ds5-controller.js: getSystemInfo(1, 19, 17), chars 5-6 = color code).
      if (/^[A-Za-z0-9]{17}$/.test(raw)) {
        return { serial: raw, malformedSerial: false, blockedByOs: false, channelUnsettled: false };
      }
      return { serial: '', malformedSerial: Boolean(raw), blockedByOs: false, channelUnsettled: false };
    } catch (err) {
      if (isOsPermissionError(err)) {
        return { serial: '', malformedSerial: false, blockedByOs: true, channelUnsettled: false };
      }
      return { serial: '', malformedSerial: false, blockedByOs: false, channelUnsettled: true };
    }
  }

  /**
   * Read controller's own Bluetooth MAC exclusively via dualshock-tools's verified
   * getBdAddr() exchange: SET 0x80 [9, 2] -> GET 0x81, offset 4 (6B little-endian).
   * Does NOT fall back to report 0x09 (which dualshock-tools uses for Paired Host MAC).
   */
  async function readDS5BtMac(device) {
    try {
      const deadline = Date.now() + DS5_COMMAND_TIMEOUT_MS;
      const remaining = () => Math.max(0, deadline - Date.now());
      const req = allocFeaturePayload(device, 0x80, [9, 2]);
      await withTimeout(device.sendFeatureReport(0x80, req), remaining(), 'DS5 BT MAC query');
      for (let attempt = 0; attempt < DS5_POLL_ATTEMPTS; attempt++) {
        const timeLeft = remaining();
        if (timeLeft <= 0) {
          return { btMac: '', blockedByOs: false, channelUnsettled: true };
        }
        const view = await withTimeout(device.receiveFeatureReport(0x81), timeLeft, 'DS5 BT MAC read');
        if (
          view.byteLength >= 10 &&
          view.getUint8(0) === 0x81 &&
          view.getUint8(1) === 9 &&
          view.getUint8(2) === 2
        ) {
          const mac = formatSonyMac(view, 4);
          return { btMac: mac, blockedByOs: false, channelUnsettled: false };
        }
        if (attempt < DS5_POLL_ATTEMPTS - 1 && remaining() > DS5_POLL_INTERVAL_MS) {
          await sleep(DS5_POLL_INTERVAL_MS);
        }
      }
      return { btMac: '', blockedByOs: false, channelUnsettled: false };
    } catch (err) {
      if (isOsPermissionError(err)) {
        return { btMac: '', blockedByOs: true, channelUnsettled: false };
      }
      return { btMac: '', blockedByOs: false, channelUnsettled: true };
    }
  }

  /**
   * Read the paired HOST Bluetooth MAC via report 0x09 bytes 10–15 (little-endian),
   * matching ds5-controller.js getPairedHostAddr(). Kept strictly separate from btMac.
   */
  async function readDS5PairedHostMac(device) {
    try {
      const view09 = await withTimeout(
        device.receiveFeatureReport(0x09),
        800,
        'DS5 report 0x09 (paired host MAC)'
      );
      if (view09.byteLength >= 16 && view09.getUint8(0) === 0x09) {
        return { pairedHostMac: formatSonyMac(view09, 10), channelUnsettled: false };
      }
      return { pairedHostMac: '', channelUnsettled: false };
    } catch (err) {
      return {
        pairedHostMac: '',
        channelUnsettled: !isOsPermissionError(err)
      };
    }
  }

  /**
   * Read-only DualSense / Edge authenticity check using a bounded polling loop.
   * Accepts p2 === 2 or p2 === 4 in the 0x81 echo (matching ds5-controller.js and
   * ds5-edge-controller.js), ignores stale/unrelated 0x81 responses while polling,
   * and keeps delayed/inconclusive/timed-out/error outcomes Unverified instead of
   * flagging a suspected clone.
   */
  async function checkDS5Authenticity(device, buildDate, isEdge, testChannelBlocked, channelUnsettled) {
    // 1. Future firmware build year check (known counterfeit signature in dualshock-tools; pure CPU check)
    const yearMatch = (buildDate || '').trim().match(/(\d{4})$/);
    if (yearMatch && parseInt(yearMatch[1], 10) > new Date().getFullYear()) {
      return {
        isClone: true,
        isUnverified: false,
        blockedByOs: testChannelBlocked,
        channelUnsettled: channelUnsettled,
        status: 'Suspected Clone (future firmware build date)'
      };
    }

    if (testChannelBlocked) {
      return {
        isClone: false,
        isUnverified: true,
        blockedByOs: true,
        channelUnsettled: channelUnsettled,
        status: 'Unverified (OS blocked 0x80 query)'
      };
    }

    if (channelUnsettled) {
      return {
        isClone: false,
        isUnverified: true,
        blockedByOs: false,
        channelUnsettled: true,
        status: 'Unverified (stopped after earlier USB timeout/error)'
      };
    }

    // 2. Read-only in-memory finetune query (dualshock-tools detectClone: [12, 2] DS5 / [12, 4] Edge)
    try {
      const deadline = Date.now() + DS5_COMMAND_TIMEOUT_MS;
      const remaining = () => Math.max(0, deadline - Date.now());
      const action = isEdge ? 4 : 2;
      const req = allocFeaturePayload(device, 0x80, [12, action]);
      await withTimeout(device.sendFeatureReport(0x80, req), remaining(), 'DS5 authenticity probe');

      for (let attempt = 0; attempt < DS5_POLL_ATTEMPTS; attempt++) {
        const waitMs = attempt === 0 ? 100 : DS5_POLL_INTERVAL_MS;
        if (remaining() > waitMs) {
          await sleep(waitMs);
        }
        const timeLeft = remaining();
        if (timeLeft <= 0) {
          return {
            isClone: false,
            isUnverified: true,
            blockedByOs: false,
            channelUnsettled: true,
            status: 'Unverified (authenticity query timed out — close Steam/DS4Windows or check USB cable)'
          };
        }

        const view = await withTimeout(
          device.receiveFeatureReport(0x81),
          timeLeft,
          'DS5 authenticity read'
        );

        if (view.byteLength < 4) {
          continue;
        }
        const cmd = view.getUint8(0);
        const p1 = view.getUint8(1);
        const p2 = view.getUint8(2);
        const p3 = view.getUint8(3);

        // Ignore unrelated or stale 0x81 packets from other commands and keep polling.
        if (cmd !== 0x81 || p1 !== 12 || (p2 !== 2 && p2 !== 4)) {
          continue;
        }

        // Command is still executing (0/1); continue polling within deadline.
        if (p3 === 0 || p3 === 1) {
          continue;
        }

        // Completed echo for [12, 2|4].
        if (p3 === 2) {
          if (view.byteLength < 28) {
            return {
              isClone: true,
              isUnverified: false,
              blockedByOs: false,
              channelUnsettled: false,
              status: 'Suspected Clone (short finetune response)'
            };
          }
          return {
            isClone: false,
            isUnverified: false,
            blockedByOs: false,
            channelUnsettled: false,
            status: 'Likely genuine Sony OEM (OEM-compatible response)'
          };
        }

        // Non-standard completion status byte: treat conservatively as Unverified rather than clone.
        return {
          isClone: false,
          isUnverified: true,
          blockedByOs: false,
          channelUnsettled: false,
          status: `Unverified (unexpected finetune status ${hex(p3, 2)})`
        };
      }

      // Polling window elapsed with no matching [12, 2|4] response (delayed, zeroed, or stale packets).
      return {
        isClone: false,
        isUnverified: true,
        blockedByOs: false,
        channelUnsettled: false,
        status: 'Unverified (no matching finetune response within polling window)'
      };
    } catch (err) {
      if (isOsPermissionError(err)) {
        return {
          isClone: false,
          isUnverified: true,
          blockedByOs: true,
          channelUnsettled: false,
          status: 'Unverified (OS blocked 0x80 query)'
        };
      }
      if (err && err.code === 'TIMEOUT') {
        return {
          isClone: false,
          isUnverified: true,
          blockedByOs: false,
          channelUnsettled: true,
          status: 'Unverified (authenticity query timed out — close Steam/DS4Windows or check USB cable)'
        };
      }
      return {
        isClone: false,
        isUnverified: true,
        blockedByOs: false,
        channelUnsettled: true,
        status: 'Unverified (authenticity query communication error)'
      };
    }
  }

  /**
   * Read DualSense Edge stick module barcodes.
   * Verified across ds5-edge-controller.js (lines 42-43, 80-91, 99, 110, 121) and
   * ds5-controller.js (lines 207-208):
   *   - Slot 0 = Left module (getBarcode() calls the local var `r_bc` and returns [l_bc, r_bc],
   *     which getInfo() then swaps back: Left = sticks_barcode[1] = slot 0)
   *   - Slot 1 = Right module (getInfo() assigns Right = sticks_barcode[0] = slot 1)
   */
  async function readEdgeModuleBarcodes(device) {
    async function readSlot(slotIndex) {
      const deadline = Date.now() + DS5_COMMAND_TIMEOUT_MS;
      const remaining = () => Math.max(0, deadline - Date.now());
      const req = allocFeaturePayload(device, 0x80, [21, 34, slotIndex]);
      await withTimeout(device.sendFeatureReport(0x80, req), remaining(), `Edge module slot ${slotIndex} query`);
      for (let attempt = 0; attempt < DS5_POLL_ATTEMPTS; attempt++) {
        const waitMs = attempt === 0 ? 100 : DS5_POLL_INTERVAL_MS;
        if (remaining() > waitMs) {
          await sleep(waitMs);
        }
        const timeLeft = remaining();
        if (timeLeft <= 0) {
          throw makeError('TIMEOUT', `Edge module slot ${slotIndex} read timed out`);
        }
        const view = await withTimeout(
          device.receiveFeatureReport(0x81),
          timeLeft,
          `Edge module slot ${slotIndex} read`
        );
        if (
          view.byteLength >= 38 &&
          view.getUint8(0) === 0x81 &&
          view.getUint8(1) === 21 &&
          view.getUint8(2) === 34
        ) {
          const raw = decodeCleanAscii(sliceBytes(view, 21, 38));
          return /^[A-Za-z0-9_-]{4,20}$/.test(raw) ? raw : '';
        }
      }
      return '';
    }

    try {
      const leftBc = await readSlot(0);
      const rightBc = await readSlot(1);
      if (leftBc || rightBc) {
        return {
          edgeModules: `L: ${leftBc || 'Not Installed'} | R: ${rightBc || 'Not Installed'}`,
          blockedByOs: false,
          channelUnsettled: false
        };
      }
      return { edgeModules: '', blockedByOs: false, channelUnsettled: false };
    } catch (err) {
      return {
        edgeModules: '',
        blockedByOs: isOsPermissionError(err),
        channelUnsettled: !isOsPermissionError(err)
      };
    }
  }

  async function readDS5(device, modelMeta) {
    if (!hasFeatureReport(device, 0x20)) {
      throw makeError(
        'BLUETOOTH_OR_MISSING_REPORT',
        'USB feature report 0x20 is unavailable. Disconnect Bluetooth and connect with a USB data cable.'
      );
    }

    const view20 = await withTimeout(
      device.receiveFeatureReport(0x20),
      1500,
      'DS5 report 0x20'
    );
    if (view20.byteLength !== 64 || view20.getUint8(0) !== 0x20) {
      throw makeError(
        'INVALID_REPORT',
        `Unexpected DualSense report 0x20 response (${view20.byteLength} bytes).`
      );
    }

    const isEdge = modelMeta.family === 'DS5_EDGE';
    const buildDate = decodeCleanAscii(sliceBytes(view20, 1, 12));
    const buildTime = decodeCleanAscii(sliceBytes(view20, 12, 20));
    const firmwareBuild = [buildDate, buildTime].filter(Boolean).join(' ');
    const hwInfo = view20.getUint32(24, true);
    const board = isEdge ? 'Not applicable (DualSense Edge)' : mapDS5Board(hwInfo);

    let testChannelBlocked = false;
    let channelUnsettled = false;

    // Step 1: Factory serial (0x80 [1,19] -> 0x81)
    const serialResult = await readDS5Serial(device);
    const serial = serialResult.serial;
    const color = serial ? decodeDS5Color(serial) : '';
    if (serialResult.blockedByOs) testChannelBlocked = true;
    if (serialResult.channelUnsettled) channelUnsettled = true;

    // Step 2: Controller Bluetooth MAC (0x80 [9,2] -> 0x81) — skip if channel blocked or unsettled
    let btMac = '';
    if (!testChannelBlocked && !channelUnsettled) {
      const btResult = await readDS5BtMac(device);
      btMac = btResult.btMac;
      if (btResult.blockedByOs) testChannelBlocked = true;
      if (btResult.channelUnsettled) channelUnsettled = true;
    }

    // Step 3: Authenticity probe (bounded 5-attempt polling loop; always runs pure-CPU build-year check)
    const auth = await checkDS5Authenticity(device, buildDate, isEdge, testChannelBlocked, channelUnsettled);
    if (auth.blockedByOs) testChannelBlocked = true;
    if (auth.channelUnsettled) channelUnsettled = true;

    // Step 4: DualSense Edge stick module barcodes — strictly skipped if clone, unverified, blocked, or unsettled
    let edgeModules = '';
    if (isEdge && !auth.isClone && !auth.isUnverified && !testChannelBlocked && !channelUnsettled) {
      const edgeResult = await readEdgeModuleBarcodes(device);
      edgeModules = edgeResult.edgeModules;
      if (edgeResult.blockedByOs) testChannelBlocked = true;
      if (edgeResult.channelUnsettled) channelUnsettled = true;
    }

    // Step 5: Paired Host MAC (separate report 0x09, bytes 10–15) — skip if the HID handle timed out/errored
    let pairedHostMac = '';
    if (!channelUnsettled) {
      const hostResult = await readDS5PairedHostMac(device);
      pairedHostMac = hostResult.pairedHostMac;
      if (hostResult.channelUnsettled) channelUnsettled = true;
    }

    const identificationStatus = (serial && !auth.isClone && !auth.isUnverified && !channelUnsettled)
      ? 'Read successfully'
      : 'Partially read';

    const noteParts = [];
    if (channelUnsettled) {
      noteParts.push('Stopped remaining USB queries after a timeout or communication error to avoid unsettled WebHID responses. Close Steam/DS4Windows or check your USB cable and retry.');
    } else if (!serial) {
      if (serialResult.malformedSerial) {
        noteParts.push('Hardware revision read cleanly, but the returned serial string did not match Sony\'s expected 17-character alphanumeric factory format and was withheld.');
      } else {
        noteParts.push('Hardware revision read cleanly, but factory serial & color require report 0x80/0x81 access (close Steam/DS4Windows and retry).');
      }
    }

    return {
      platform: 'PlayStation',
      model: modelMeta.name,
      board: board,
      serial: serial,
      serialLabel: 'Factory serial number',
      color: color,
      btMac: btMac,
      pairedHostMac: pairedHostMac,
      edgeModules: edgeModules,
      authenticity: auth.status,
      isClone: auth.isClone,
      identificationStatus: identificationStatus,
      firmwareBuild: firmwareBuild,
      vendorId: hex(device.vendorId, 4),
      productId: hex(device.productId, 4),
      hardwareCode: hex(hwInfo, 8),
      source: 'USB / WebHID',
      note: noteParts.join(' ')
    };
  }

  /* -------------------------------------------------------------------------
   * Public Entry Points
   * ------------------------------------------------------------------------- */

  function getCapabilities() {
    return {
      webHid: typeof navigator !== 'undefined' && 'hid' in navigator,
      webUsb: typeof navigator !== 'undefined' && 'usb' in navigator
    };
  }

  /**
   * One-click PlayStation (PS4 / PS5 DualSense / DualSense Edge) USB identification via WebHID.
   */
  async function identifyPlayStation() {
    if (!getCapabilities().webHid) {
      throw makeError(
        'UNSUPPORTED_BROWSER',
        'WebHID is unavailable in this browser. Use desktop Chrome, Edge, or Brave over HTTPS.'
      );
    }
    if (isBusy) {
      throw makeError('BUSY', 'A controller check is already in progress.');
    }

    isBusy = true;
    let device = null;
    try {
      const filters = Object.keys(SUPPORTED_PLAYSTATION_PIDS).map(pid => ({
        vendorId: SONY_VID,
        productId: Number(pid)
      }));

      const devices = await navigator.hid.requestDevice({ filters });
      if (!devices || devices.length === 0) {
        throw makeError('CANCELLED', 'No PlayStation controller was selected.');
      }

      device = devices[0];
      const modelMeta = SUPPORTED_PLAYSTATION_PIDS[device.productId];
      if (!modelMeta) {
        throw makeError(
          'UNSUPPORTED_DEVICE',
          `Unsupported Sony product ID (${hex(device.productId, 4)}). Only PS4, PS5 DualSense, and DualSense Edge are supported.`
        );
      }

      if (device.opened) {
        await device.close();
        await sleep(250);
      }
      await device.open();

      if (modelMeta.family === 'DS4') {
        return await readDS4(device, modelMeta);
      }
      return await readDS5(device, modelMeta);
    } catch (err) {
      if (err && err.code) throw err;
      if (isOsPermissionError(err)) {
        throw makeError(
          'OS_ACCESS_DENIED',
          'Browser or OS denied USB HID access. Close Steam or DS4Windows and try again.',
          err
        );
      }
      throw makeError(
        'CONNECTION_FAILED',
        err && err.message ? err.message : 'Could not communicate with the PlayStation controller over USB.',
        err
      );
    } finally {
      if (device && device.opened) {
        try { await device.close(); } catch (_) { /* best-effort release */ }
      }
      isBusy = false;
    }
  }

  /**
   * One-click Microsoft Xbox USB identification via WebUSB descriptors.
   * Allows selecting any Microsoft (VID 0x045E) USB device so unlisted/newer Xbox
   * PIDs remain selectable, then classifies known Xbox controllers vs. unrecognized
   * Microsoft peripherals post-selection without calling device.open().
   */
  async function identifyXbox() {
    if (!getCapabilities().webUsb) {
      throw makeError(
        'UNSUPPORTED_BROWSER',
        'WebUSB is unavailable in this browser. Use desktop Chrome, Edge, or Brave over HTTPS.'
      );
    }
    if (isBusy) {
      throw makeError('BUSY', 'A controller check is already in progress.');
    }

    isBusy = true;
    try {
      const usbDevice = await navigator.usb.requestDevice({
        filters: [{ vendorId: MICROSOFT_VID }]
      });

      const pid = usbDevice.productId;
      const pidHex = hex(pid, 4);
      const vidHex = hex(usbDevice.vendorId, 4);
      const mappedModel = KNOWN_XBOX_PIDS[pid] || '';
      const rawProductName = (usbDevice.productName || '').trim();
      const serial = (usbDevice.serialNumber || '').trim();
      const fwVer = (usbDevice.deviceVersionMajor !== undefined)
        ? `${usbDevice.deviceVersionMajor}.${usbDevice.deviceVersionMinor}.${usbDevice.deviceVersionSubminor}`
        : '';

      const looksLikeControllerName = /\b(xbox|controller|gamepad)\b/i.test(rawProductName);
      const isKnownXbox = Boolean(mappedModel);

      if (!isKnownXbox && !looksLikeControllerName) {
        return {
          platform: 'Microsoft USB (Unverified)',
          model: rawProductName
            ? `Unrecognized Microsoft USB Device (${rawProductName}, PID ${pidHex})`
            : `Unrecognized Microsoft USB Device (PID ${pidHex})`,
          board: 'Not applicable',
          serial: serial,
          serialLabel: 'USB device serial descriptor',
          color: 'Not exposed over USB',
          btMac: '',
          pairedHostMac: '',
          edgeModules: '',
          authenticity: `Microsoft VID ${vidHex} (PID ${pidHex} not in known Xbox list)`,
          isClone: false,
          isUnrecognizedDevice: true,
          identificationStatus: 'Unrecognized Microsoft USB device',
          firmwareBuild: '',
          vendorId: vidHex,
          productId: pidHex,
          hardwareCode: fwVer ? `PID ${pidHex} / USB Dev v${fwVer}` : `PID ${pidHex}`,
          source: 'USB / WebUSB Descriptor',
          note: 'This Microsoft USB device is not in our known Xbox controller list (it may be a mouse, keyboard, webcam, dock, or an unlisted Xbox revision). Please confirm you selected your controller or type the model number from inside the battery bay.'
        };
      }

      const model = isKnownXbox
        ? mappedModel
        : `Unlisted Xbox USB Controller (${rawProductName}, PID ${pidHex})`;

      const authenticity = isKnownXbox
        ? `Microsoft USB VID ${vidHex} (known Xbox PID ${pidHex})`
        : `Microsoft USB VID ${vidHex} (unlisted PID ${pidHex})`;

      const identificationStatus = (isKnownXbox && serial)
        ? 'Read successfully'
        : 'Partially read';

      const note = serial
        ? 'Read directly from USB descriptor without claiming the driver interface (USB Vendor ID and product name alone do not prove controller authenticity; USB serial format may differ from the 14-digit sticker inside the battery bay; Xbox does not expose board revision or shell color over USB).'
        : 'Xbox model detected from USB descriptor, but no USB serial descriptor was exposed (USB Vendor ID and product name alone do not prove controller authenticity). You can type the 14-digit serial from the battery bay sticker into the notes below.';

      return {
        platform: 'Xbox',
        model: model,
        board: 'Not exposed over USB',
        serial: serial,
        serialLabel: 'USB device serial descriptor',
        color: 'Not exposed over USB',
        btMac: '',
        pairedHostMac: '',
        edgeModules: '',
        authenticity: authenticity,
        isClone: false,
        isUnrecognizedDevice: false,
        identificationStatus: identificationStatus,
        firmwareBuild: '',
        vendorId: vidHex,
        productId: pidHex,
        hardwareCode: fwVer ? `PID ${pidHex} / USB Dev v${fwVer}` : `PID ${pidHex}`,
        source: 'USB / WebUSB Descriptor',
        note: note
      };
    } catch (err) {
      if (err && err.name === 'NotFoundError') {
        throw makeError(
          'CANCELLED',
          'No Microsoft USB device was selected. Note: Windows Xbox drivers may hide controllers from WebUSB—if your controller did not appear, enter your model number (inside the battery bay) manually.'
        );
      }
      if (isOsPermissionError(err)) {
        throw makeError(
          'OS_ACCESS_DENIED',
          'The OS/browser blocked WebUSB access for this device. Enter your model number from inside the battery bay manually.',
          err
        );
      }
      throw makeError(
        'CONNECTION_FAILED',
        err && err.message ? err.message : 'Could not read the Xbox controller USB descriptor.',
        err
      );
    } finally {
      isBusy = false;
    }
  }

  global.ControllerIdentifier = Object.freeze({
    getCapabilities,
    identifyPlayStation,
    identifyXbox
  });
})(window);