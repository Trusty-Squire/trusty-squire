import type { ShieldMode } from "./types.js";

export function renderWorkerScript(): string {
  return `// Dedicated Web Worker probe for main-vs-worker navigator consistency
self.addEventListener("message", function () {
  var nav = self.navigator || {};
  var snapshot = {
    userAgent: typeof nav.userAgent === "string" ? nav.userAgent : "",
    platform: typeof nav.platform === "string" ? nav.platform : "",
    languages: Array.isArray(nav.languages) ? Array.prototype.slice.call(nav.languages) : [],
    hardwareConcurrency: typeof nav.hardwareConcurrency === "number" ? nav.hardwareConcurrency : null,
    deviceMemory: typeof nav.deviceMemory === "number" ? nav.deviceMemory : null,
    webdriver: typeof nav.webdriver === "boolean" ? nav.webdriver : null
  };
  self.postMessage(snapshot);
});
`;
}

export function renderIframeHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Shield Verification Frame</title>
  <style>
    body {
      margin: 0;
      padding: 12px;
      font-family: system-ui, -apple-system, sans-serif;
      background: #f8fafc;
      color: #0f172a;
    }
    .frame-row {
      display: flex;
      gap: 8px;
      align-items: center;
    }
    label {
      font-size: 13px;
      font-weight: 600;
      display: block;
      margin-bottom: 6px;
    }
    input {
      flex: 1;
      padding: 8px 10px;
      border: 1px solid #cbd5e1;
      border-radius: 6px;
      font-size: 14px;
    }
    button {
      padding: 8px 12px;
      border: 1px solid #334155;
      border-radius: 6px;
      background: #1e293b;
      color: #ffffff;
      font-size: 13px;
      cursor: pointer;
    }
    .confirmed {
      margin-top: 6px;
      font-size: 12px;
      color: #15803d;
      min-height: 16px;
    }
  </style>
</head>
<body>
  <label for="iframe-code">Invite Verification Code (Same-Origin Frame)</label>
  <div class="frame-row">
    <input id="iframe-code" name="iframeCode" type="text" placeholder="e.g. SHIELD-2026" autocomplete="off" />
    <button id="iframe-confirm" type="button">Verify Code</button>
  </div>
  <div id="iframe-status" class="confirmed" aria-live="polite"></div>
  <script>
    (function () {
      var input = document.getElementById("iframe-code");
      var button = document.getElementById("iframe-confirm");
      var status = document.getElementById("iframe-status");
      var slotMap = Object.create(null);
      var slotSeq = 0;
      var prevLen = 0;
      var lastEraseTs = -1e9;
      var lastKeydownTs = -1e9;
      var activeDown = null;
      var state = {
        attempted: false,
        focused: false,
        typedLength: 0,
        clicked: false,
        pointerTrusted: null,
        keyTrusted: null
      };
      function absNow() {
        return performance.timeOrigin + performance.now();
      }
      function slotFor(code) {
        var k = String(code || "unknown");
        if (!slotMap[k]) {
          slotSeq += 1;
          slotMap[k] = "fk" + String(slotSeq);
        }
        return slotMap[k];
      }
      function emit(extra) {
        try {
          window.parent.postMessage(
            Object.assign({ type: "shield-iframe-telemetry", payload: state }, extra || {}),
            window.location.origin
          );
        } catch (_) {}
      }
      input.addEventListener("focus", function () {
        state.attempted = true;
        state.focused = true;
        emit();
      });
      input.addEventListener("keydown", function (ev) {
        var now = performance.now();
        state.attempted = true;
        lastKeydownTs = now;
        var isErase = ev.key === "Backspace" || ev.key === "Delete";
        var isSelectAll = (ev.ctrlKey || ev.metaKey) && String(ev.key || "").toLowerCase() === "a";
        if (isErase || isSelectAll) lastEraseTs = now;
        state.keyTrusted = state.keyTrusted === null ? Boolean(ev.isTrusted) : (state.keyTrusted && Boolean(ev.isTrusted));
        emit({
          keyEvent: {
            type: "keydown",
            slot: slotFor(ev.code),
            absT: absNow(),
            isTrusted: Boolean(ev.isTrusted),
            targetId: "iframe-code",
            isEraseKey: isErase,
            isSelectAll: isSelectAll
          }
        });
      });
      input.addEventListener("keyup", function (ev) {
        var isErase = ev.key === "Backspace" || ev.key === "Delete";
        var isSelectAll = (ev.ctrlKey || ev.metaKey) && String(ev.key || "").toLowerCase() === "a";
        emit({
          keyEvent: {
            type: "keyup",
            slot: slotFor(ev.code),
            absT: absNow(),
            isTrusted: Boolean(ev.isTrusted),
            targetId: "iframe-code",
            isEraseKey: isErase,
            isSelectAll: isSelectAll
          }
        });
      });
      input.addEventListener("input", function (ev) {
        var now = performance.now();
        state.attempted = true;
        var nextLen = input.value.length;
        var pLen = prevLen;
        prevLen = nextLen;
        state.typedLength = nextLen;
        emit({
          inputEvent: {
            absT: absNow(),
            targetId: "iframe-code",
            inputType: typeof ev.inputType === "string" ? ev.inputType : null,
            isTrusted: Boolean(ev.isTrusted),
            valueLength: nextLen,
            prevValueLength: pLen,
            clearedToEmpty: nextLen === 0 && (pLen > 0 || ev.inputType === "insertReplacementText" || ev.inputType === null),
            hadRecentEraseKey: now - lastEraseTs <= 350,
            hadRecentKeydown: now - lastKeydownTs <= 350
          }
        });
      });
      button.addEventListener("pointerdown", function (ev) {
        state.attempted = true;
        state.pointerTrusted = state.pointerTrusted === null ? Boolean(ev.isTrusted) : (state.pointerTrusted && Boolean(ev.isTrusted));
        activeDown = {
          absDown: absNow(),
          absUp: null,
          x: Math.round(ev.clientX * 10) / 10,
          y: Math.round(ev.clientY * 10) / 10,
          targetTag: "button",
          targetId: "iframe-confirm",
          isTrustedDown: Boolean(ev.isTrusted),
          isTrustedUp: null,
          inIframe: true
        };
        emit();
      });
      button.addEventListener("pointerup", function (ev) {
        if (activeDown && activeDown.absUp === null) {
          activeDown.absUp = absNow();
          activeDown.isTrustedUp = Boolean(ev.isTrusted);
          emit({ clickEvent: activeDown });
          activeDown = null;
        }
      });
      button.addEventListener("click", function (ev) {
        state.attempted = true;
        state.clicked = true;
        if (state.pointerTrusted === null) {
          state.pointerTrusted = Boolean(ev.isTrusted);
        }
        status.textContent = "Verified (" + String(input.value.length) + " chars)";
        if (activeDown) {
          activeDown.absUp = absNow();
          activeDown.isTrustedUp = Boolean(ev.isTrusted);
          emit({ clickEvent: activeDown });
          activeDown = null;
        } else {
          emit();
        }
      });
    })();
  </script>
</body>
</html>
`;
}

export function renderGauntletHtml(options: { mode: ShieldMode; sessionId: string }): string {
  const safeMode = options.mode;
  const safeSessionId = options.sessionId.replace(/[^a-zA-Z0-9_-]/g, "");
  const modeLabel =
    safeMode === "human"
      ? "Human Baseline Capture Mode (Anonymous Stats Only — No Real Account Created)"
      : safeMode === "serve"
        ? "Interactive Local Inspection Mode"
        : "Automated Shield Benchmark Mode";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Trusty Squire Shield — Local Signup Gauntlet</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 32px 16px 80px;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #f1f5f9;
      color: #0f172a;
      line-height: 1.5;
    }
    .container {
      max-width: 560px;
      margin: 0 auto;
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 12px;
      padding: 28px;
      box-shadow: 0 2px 10px rgba(15, 23, 42, 0.05);
    }
    .badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 999px;
      background: #e0f2fe;
      color: #0369a1;
      font-size: 12px;
      font-weight: 600;
      margin-bottom: 12px;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 22px;
    }
    .subtitle {
      margin: 0 0 24px;
      color: #475569;
      font-size: 14px;
    }
    .field {
      margin-bottom: 18px;
    }
    label.field-label {
      display: block;
      font-size: 14px;
      font-weight: 600;
      margin-bottom: 6px;
    }
    input[type="text"],
    input[type="email"],
    select {
      width: 100%;
      padding: 10px 12px;
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      font-size: 15px;
      background: #ffffff;
    }
    .scroll-spacer {
      margin: 28px 0;
      padding: 20px;
      border-radius: 8px;
      background: #f8fafc;
      border: 1px dashed #cbd5e1;
      min-height: 460px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      color: #475569;
      font-size: 13px;
    }
    .iframe-wrap {
      margin: 20px 0;
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      overflow: hidden;
    }
    iframe {
      width: 100%;
      height: 108px;
      border: 0;
      display: block;
    }
    .checkbox-row {
      display: flex;
      gap: 10px;
      align-items: center;
      margin: 20px 0;
      font-size: 14px;
    }
    button[type="submit"] {
      width: 100%;
      padding: 12px 16px;
      border: 0;
      border-radius: 8px;
      background: #0f172a;
      color: #ffffff;
      font-size: 15px;
      font-weight: 600;
      cursor: pointer;
    }
    button[type="submit"]:hover {
      background: #1e293b;
    }
    #shield-status {
      margin-top: 20px;
      padding: 14px;
      border-radius: 8px;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      font-size: 13px;
      white-space: pre-wrap;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
  </style>
</head>
<body>
  <main class="container">
    <div class="badge">${modeLabel}</div>
    <h1>Local Shield Signup Gauntlet</h1>
    <p class="subtitle">
      100% local loopback test page (127.0.0.1). No external requests and no real accounts are created.
      In human baseline mode, only anonymous numeric timing and trajectory statistics are saved.
    </p>

    <form id="signup-form" novalidate>
      <div class="field">
        <label class="field-label" for="full-name">Full Name</label>
        <input id="full-name" name="fullName" type="text" required placeholder="Alex Rivera" autocomplete="off" />
      </div>

      <div class="field">
        <label class="field-label" for="email">Work Email</label>
        <input id="email" name="email" type="email" required placeholder="alex@example.com" autocomplete="off" />
      </div>

      <div class="field">
        <label class="field-label" for="role">Primary Role</label>
        <select id="role" name="role" required>
          <option value="">Select a role...</option>
          <option value="developer">Developer</option>
          <option value="designer">Designer</option>
          <option value="founder">Founder</option>
          <option value="researcher">Researcher</option>
        </select>
      </div>

      <section class="scroll-spacer" aria-label="Local terms overview">
        <div>
          <strong>Local Test Harness Agreement</strong>
          <p>
            Scroll down to complete the embedded verification frame and submit this local test form.
            Pointer trajectories, keystroke timing distributions, scroll authenticity, and browser
            environment properties are evaluated locally on this machine.
          </p>
        </div>
        <div>
          <p>
            Privacy guarantee: typed form values are never persisted in human baseline files or
            scorecard reports. Only aggregate numeric distributions are recorded.
          </p>
        </div>
      </section>

      <div class="iframe-wrap">
        <iframe id="shield-frame" name="shield-frame" title="Verification Frame" src="/iframe.html"></iframe>
      </div>

      <label class="checkbox-row" for="terms">
        <input id="terms" name="terms" type="checkbox" required />
        <span>I understand this is a local-only test form with synthetic data.</span>
      </label>

      <button id="submit-btn" type="submit">Create Local Test Account</button>
    </form>

    <div id="shield-status" role="status" aria-live="polite">Probe collector active. Complete and submit the form to score this session.</div>
  </main>

  <script>
    (function () {
      var SHIELD_MODE = ${JSON.stringify(safeMode)};
      var SESSION_ID = ${JSON.stringify(safeSessionId)};
      var PAGE_LOAD_TS = performance.now();
      var MAX_MOVES = 4000;
      var MAX_KEYS = 1000;
      var MAX_SCROLLS = 500;
      var MAX_FOCUS = 300;

      var statusEl = document.getElementById("shield-status");
      var formEl = document.getElementById("signup-form");

      function fnv1aHex(str) {
        var h = 0x811c9dc5;
        for (var i = 0; i < str.length; i++) {
          h ^= str.charCodeAt(i);
          h = Math.imul(h, 0x01000193);
        }
        return (h >>> 0).toString(16).padStart(8, "0");
      }

      // 1. CDP Runtime.enable serialization trap
      // Checks both Error.prepareStackTrace (works on modern V8 / Chrome 130-148+)
      // and Error.stack getter (older V8), sampled at load, periodically mid-session
      // (to catch transient CDP Runtime.enable calls during observation), and at submit.
      function runRuntimeEnableTrap() {
        var consoleDebugGetter = false;
        var errorStackGetter = false;
        var prepareStackTrace = false;
        try {
          var origPrepare = Error.prepareStackTrace;
          Error.prepareStackTrace = function (err, sites) {
            prepareStackTrace = true;
            return typeof origPrepare === "function" ? origPrepare(err, sites) : "";
          };
          console.debug(new Error("shield-cdp-probe"));
          Error.prepareStackTrace = origPrepare;
        } catch (_) {}
        try {
          var err1 = new Error();
          Object.defineProperty(err1, "stack", {
            configurable: true,
            get: function () {
              consoleDebugGetter = true;
              return "";
            }
          });
          console.debug(err1);
        } catch (_) {}
        try {
          var err2 = new Error();
          Object.defineProperty(err2, "stack", {
            configurable: true,
            get: function () {
              errorStackGetter = true;
              return "";
            }
          });
          console.log(err2);
        } catch (_) {}
        return {
          consoleDebugGetter: consoleDebugGetter,
          errorStackGetter: errorStackGetter,
          prepareStackTrace: prepareStackTrace,
          triggered: prepareStackTrace || consoleDebugGetter || errorStackGetter
        };
      }

      var initialRuntimeTrap = runRuntimeEnableTrap();
      var duringSessionRuntimeTrap = {
        consoleDebugGetter: false,
        errorStackGetter: false,
        prepareStackTrace: false,
        triggered: false
      };
      var runtimeTrapTimer = setInterval(function () {
        if (duringSessionRuntimeTrap.triggered) return;
        var sample = runRuntimeEnableTrap();
        if (sample.triggered) {
          duringSessionRuntimeTrap = sample;
        }
      }, 40);

      // 2. Native function toString integrity
      function isNativeFn(fn) {
        if (typeof fn !== "function") return { native: false, snippet: String(typeof fn) };
        try {
          var str = Function.prototype.toString.call(fn);
          var trimmed = str.replace(/\\s+/g, " ").trim();
          var native = /^function\\s*[^{]*\\{\\s*\\[native code\\]\\s*\\}$/.test(trimmed);
          return { native: native, snippet: trimmed.slice(0, 80) };
        } catch (err) {
          return { native: false, snippet: "error:" + String(err) };
        }
      }

      function collectNativeIntegrity() {
        var checks = [];
        var candidates = [];
        candidates.push(["Function.prototype.toString", Function.prototype.toString]);
        candidates.push(["Object.getOwnPropertyDescriptor", Object.getOwnPropertyDescriptor]);
        if (typeof Permissions !== "undefined" && Permissions.prototype) {
          candidates.push(["Permissions.prototype.query", Permissions.prototype.query]);
        }
        if (typeof HTMLCanvasElement !== "undefined" && HTMLCanvasElement.prototype) {
          candidates.push(["HTMLCanvasElement.prototype.toDataURL", HTMLCanvasElement.prototype.toDataURL]);
        }
        if (typeof WebGLRenderingContext !== "undefined" && WebGLRenderingContext.prototype) {
          candidates.push(["WebGLRenderingContext.prototype.getParameter", WebGLRenderingContext.prototype.getParameter]);
        }
        var wdDesc = typeof Navigator !== "undefined" && Navigator.prototype
          ? Object.getOwnPropertyDescriptor(Navigator.prototype, "webdriver")
          : null;
        if (wdDesc && typeof wdDesc.get === "function") {
          candidates.push(["Navigator.prototype.webdriver#get", wdDesc.get]);
        }
        for (var i = 0; i < candidates.length; i++) {
          var res = isNativeFn(candidates[i][1]);
          checks.push({ name: candidates[i][0], native: res.native, snippet: res.snippet });
        }
        var allNative = checks.every(function (c) { return c.native; });
        return { checks: checks, allNative: allNative };
      }

      // 3. Automation globals & webdriver
      function collectWebdriver() {
        var ownProp = Object.prototype.hasOwnProperty.call(navigator, "webdriver");
        var protoDesc = typeof Navigator !== "undefined" && Navigator.prototype
          ? Object.getOwnPropertyDescriptor(Navigator.prototype, "webdriver")
          : undefined;
        var getterCheck = protoDesc && typeof protoDesc.get === "function"
          ? isNativeFn(protoDesc.get)
          : { native: false, snippet: null };
        return {
          value: navigator.webdriver,
          ownPropertyOnNavigator: ownProp,
          prototypeDescriptorExists: Boolean(protoDesc),
          prototypeGetterNative: Boolean(protoDesc && typeof protoDesc.get === "function" && getterCheck.native),
          prototypeGetterSnippet: getterCheck.snippet
        };
      }

      var AUTOMATION_KEY_EXACT = new Set([
        "__playwright__binding__",
        "__pwInitScripts",
        "__pw_manual",
        "__webdriver_evaluate",
        "__selenium_evaluate",
        "__webdriver_script_function",
        "__webdriver_script_func",
        "__webdriver_script_fn",
        "__fxdriver_evaluate",
        "__driver_unwrapped",
        "__webdriver_unwrapped",
        "__driver_evaluate",
        "__selenium_unwrapped",
        "__fxdriver_unwrapped",
        "_phantom",
        "callPhantom",
        "domAutomation",
        "domAutomationController",
        "__nightmare",
        "_Selenium_IDE_Recorder"
      ]);

      function matchAutomationKeys(target) {
        var hits = [];
        try {
          var names = Object.getOwnPropertyNames(target);
          for (var i = 0; i < names.length; i++) {
            var k = names[i];
            if (AUTOMATION_KEY_EXACT.has(k) || /^\\$?cdc_/.test(k) || /^__pw/.test(k) || /^__playwright/.test(k)) {
              hits.push(k);
            }
          }
        } catch (_) {}
        return hits;
      }

      function collectAutomationGlobals() {
        var winKeys = matchAutomationKeys(window);
        var docKeys = matchAutomationKeys(document);
        var chromeObj = window.chrome;
        var chromePresent = typeof chromeObj === "object" && chromeObj !== null;
        var chromeRuntimePresent = Boolean(chromePresent && "runtime" in chromeObj && chromeObj.runtime !== undefined);
        var chromeRuntimeIdPresent = Boolean(chromeRuntimePresent && typeof chromeObj.runtime.id === "string" && chromeObj.runtime.id.length > 0);
        var chromeCsiPresent = Boolean(chromePresent && typeof chromeObj.csi === "function");
        var chromeLoadTimesPresent = Boolean(chromePresent && typeof chromeObj.loadTimes === "function");
        var uaIsChrome = /Chrome\\//.test(navigator.userAgent || "") && !/Edg\\//.test(navigator.userAgent || "");
        var chromeRuntimeAnomaly = uaIsChrome && !chromePresent;
        return {
          matchedWindowKeys: winKeys,
          matchedDocumentKeys: docKeys,
          chromePresent: chromePresent,
          chromeRuntimePresent: chromeRuntimePresent,
          chromeRuntimeIdPresent: chromeRuntimeIdPresent,
          chromeCsiPresent: chromeCsiPresent,
          chromeLoadTimesPresent: chromeLoadTimesPresent,
          chromeRuntimeAnomaly: chromeRuntimeAnomaly
        };
      }

      // 4. Main-thread navigator snapshot + Dedicated Web Worker consistency
      function mainNavSnapshot() {
        return {
          userAgent: typeof navigator.userAgent === "string" ? navigator.userAgent : "",
          platform: typeof navigator.platform === "string" ? navigator.platform : "",
          languages: Array.isArray(navigator.languages) ? Array.prototype.slice.call(navigator.languages) : [],
          hardwareConcurrency: typeof navigator.hardwareConcurrency === "number" ? navigator.hardwareConcurrency : null,
          deviceMemory: typeof navigator.deviceMemory === "number" ? navigator.deviceMemory : null,
          webdriver: typeof navigator.webdriver === "boolean" ? navigator.webdriver : null
        };
      }

      var workerPromise = new Promise(function (resolve) {
        var main = mainNavSnapshot();
        if (typeof Worker !== "function") {
          resolve({ available: false, error: "Worker API unavailable", main: main, worker: null, mismatches: [] });
          return;
        }
        var settled = false;
        var timer = setTimeout(function () {
          if (!settled) {
            settled = true;
            resolve({ available: false, error: "Worker probe timed out", main: main, worker: null, mismatches: [] });
          }
        }, 2000);
        try {
          var w = new Worker("/worker.js");
          w.addEventListener("message", function (ev) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { w.terminate(); } catch (_) {}
            var ws = ev.data || null;
            var mismatches = [];
            if (ws) {
              if (main.userAgent !== ws.userAgent) mismatches.push("userAgent");
              if (main.platform !== ws.platform) mismatches.push("platform");
              if (JSON.stringify(main.languages) !== JSON.stringify(ws.languages)) mismatches.push("languages");
              if (main.hardwareConcurrency !== ws.hardwareConcurrency) mismatches.push("hardwareConcurrency");
              if (ws.webdriver !== null && main.webdriver !== ws.webdriver) mismatches.push("webdriver");
            }
            resolve({ available: true, error: null, main: main, worker: ws, mismatches: mismatches });
          });
          w.addEventListener("error", function (err) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { w.terminate(); } catch (_) {}
            resolve({ available: false, error: String(err.message || "Worker error"), main: main, worker: null, mismatches: [] });
          });
          w.postMessage("probe");
        } catch (err) {
          clearTimeout(timer);
          resolve({ available: false, error: String(err), main: main, worker: null, mismatches: [] });
        }
      });

      // 5. Environment: WebGL + Canvas
      function collectWebglAndCanvas() {
        var canvasReadable = false;
        var canvasHash = null;
        try {
          var c2d = document.createElement("canvas");
          c2d.width = 220;
          c2d.height = 48;
          var ctx = c2d.getContext("2d");
          if (ctx) {
            ctx.fillStyle = "#f8fafc";
            ctx.fillRect(0, 0, 220, 48);
            ctx.fillStyle = "#0f172a";
            ctx.font = "16px sans-serif";
            ctx.fillText("shield-probe-2026", 10, 28);
            ctx.strokeStyle = "#0284c7";
            ctx.beginPath();
            ctx.arc(190, 24, 14, 0, Math.PI * 2);
            ctx.stroke();
            var dataUrl = c2d.toDataURL("image/png");
            if (typeof dataUrl === "string" && dataUrl.length > 100) {
              canvasReadable = true;
              canvasHash = fnv1aHex(dataUrl);
            }
          }
        } catch (_) {}

        var available = false;
        var vendor = null;
        var renderer = null;
        var unmaskedVendor = null;
        var unmaskedRenderer = null;
        var webglPixelHash = null;
        try {
          var cgl = document.createElement("canvas");
          cgl.width = 64;
          cgl.height = 64;
          var gl = cgl.getContext("webgl") || cgl.getContext("experimental-webgl");
          if (gl) {
            available = true;
            vendor = gl.getParameter(gl.VENDOR) || null;
            renderer = gl.getParameter(gl.RENDERER) || null;
            var dbg = gl.getExtension("WEBGL_debug_renderer_info");
            if (dbg) {
              unmaskedVendor = gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) || null;
              unmaskedRenderer = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || null;
            }
            gl.clearColor(0.15, 0.35, 0.65, 1.0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            var pixels = new Uint8Array(64 * 64 * 4);
            gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
            var sample = "";
            for (var p = 0; p < pixels.length; p += 64) {
              sample += pixels[p] + ",";
            }
            webglPixelHash = fnv1aHex(sample);
          }
        } catch (_) {}

        var rendererStr = String(unmaskedRenderer || renderer || "");
        var softwareRenderer = /swiftshader|llvmpipe|softpipe|mesa offscreen|microsoft basic render/i.test(rendererStr);
        return {
          available: available,
          vendor: vendor,
          renderer: renderer,
          unmaskedVendor: unmaskedVendor,
          unmaskedRenderer: unmaskedRenderer,
          softwareRenderer: softwareRenderer,
          canvasReadable: canvasReadable,
          canvasHash: canvasHash,
          webglPixelHash: webglPixelHash
        };
      }

      // 6. Permissions (queried immediately at load, before any user gesture)
      var permissionsPromise = (async function () {
        var names = ["clipboard-read", "clipboard-write", "notifications", "geolocation"];
        var out = {
          clipboardRead: null,
          clipboardWrite: null,
          notifications: null,
          geolocation: null,
          preGrantedWithoutGesture: []
        };
        if (!navigator.permissions || typeof navigator.permissions.query !== "function") {
          return out;
        }
        var keys = ["clipboardRead", "clipboardWrite", "notifications", "geolocation"];
        // Stock Chrome grants clipboard-write to active tabs by default;
        // clipboard-read, notifications, and geolocation require explicit consent.
        var sensitivePreGrantNames = new Set(["clipboard-read", "notifications", "geolocation"]);
        for (var i = 0; i < names.length; i++) {
          try {
            var res = await navigator.permissions.query({ name: names[i] });
            out[keys[i]] = res.state;
            if (res.state === "granted" && sensitivePreGrantNames.has(names[i])) {
              out.preGrantedWithoutGesture.push(names[i]);
            }
          } catch (_) {
            out[keys[i]] = null;
          }
        }
        return out;
      })();

      // 7. Window & Screen Geometry + Browser Surface
      function collectWindowGeometry() {
        var outerW = window.outerWidth || 0;
        var outerH = window.outerHeight || 0;
        var innerW = window.innerWidth || 0;
        var innerH = window.innerHeight || 0;
        var chromeW = outerW - innerW;
        var chromeH = outerH - innerH;
        return {
          outerWidth: outerW,
          outerHeight: outerH,
          innerWidth: innerW,
          innerHeight: innerH,
          screenWidth: window.screen ? window.screen.width : 0,
          screenHeight: window.screen ? window.screen.height : 0,
          availWidth: window.screen ? window.screen.availWidth : 0,
          availHeight: window.screen ? window.screen.availHeight : 0,
          screenX: typeof window.screenX === "number" ? window.screenX : 0,
          screenY: typeof window.screenY === "number" ? window.screenY : 0,
          devicePixelRatio: window.devicePixelRatio || 1,
          chromeWidthDelta: chromeW,
          chromeHeightDelta: chromeH,
          zeroChrome: outerW === innerW && outerH === innerH,
          originZeroZero: window.screenX === 0 && window.screenY === 0
        };
      }

      function checkTimezoneConsistency(tz, offsetMinutes) {
        if (!tz) return true;
        try {
          var now = new Date();
          var fmt = new Intl.DateTimeFormat("en-US", {
            timeZone: tz,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            hour12: false
          });
          var parts = {};
          var formatted = fmt.formatToParts(now);
          for (var i = 0; i < formatted.length; i++) {
            parts[formatted[i].type] = formatted[i].value;
          }
          var h = Number(parts.hour);
          if (h === 24) h = 0;
          var asUtc = Date.UTC(
            Number(parts.year),
            Number(parts.month) - 1,
            Number(parts.day),
            h,
            Number(parts.minute)
          );
          var actualUtc = Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth(),
            now.getUTCDate(),
            now.getUTCHours(),
            now.getUTCMinutes()
          );
          var intlOffsetMinutes = Math.round((actualUtc - asUtc) / 60000);
          return Math.abs(intlOffsetMinutes - offsetMinutes) <= 2;
        } catch (_) {
          return true;
        }
      }

      function collectBrowserSurface() {
        var ua = navigator.userAgent || "";
        var video = document.createElement("video");
        var audio = document.createElement("audio");
        var h264 = typeof video.canPlayType === "function" ? video.canPlayType('video/mp4; codecs="avc1.42E01E"') : "";
        var aac = typeof audio.canPlayType === "function" ? audio.canPlayType('audio/mp4; codecs="mp4a.40.2"') : "";
        var tz = null;
        try {
          tz = Intl.DateTimeFormat().resolvedOptions().timeZone || null;
        } catch (_) {}
        var tzOffset = new Date().getTimezoneOffset();
        return {
          userAgent: ua,
          headlessUa: /HeadlessChrome/i.test(ua),
          pluginsLength: navigator.plugins ? navigator.plugins.length : 0,
          mimeTypesLength: navigator.mimeTypes ? navigator.mimeTypes.length : 0,
          pdfViewerEnabled: typeof navigator.pdfViewerEnabled === "boolean" ? navigator.pdfViewerEnabled : null,
          h264Support: h264,
          aacSupport: aac,
          intlTimeZone: tz,
          timezoneOffsetMinutes: tzOffset,
          timezoneConsistent: checkTimezoneConsistency(tz, tzOffset),
          languages: Array.isArray(navigator.languages) ? Array.prototype.slice.call(navigator.languages) : []
        };
      }

      // 8. Behavioral & Observation Telemetry (zero PII / zero typed text stored)
      var firstActionTs = null;
      var pointerMoves = [];
      var pointerClicks = [];
      var activeDown = null;
      var keyEvents = [];
      var keySlotMap = Object.create(null);
      var keySlotSeq = 0;
      var lastEraseKeyTs = -1e9;
      var lastKeydownTs = -1e9;
      var inputEvents = [];
      var prevInputLengths = Object.create(null);
      var scrollEvents = [];
      var lastScrollY = window.scrollY || 0;
      var lastWheelTs = -1e9;
      var lastWheelTrusted = null;
      var lastScrollKeyTs = -1e9;
      var lastAuthenticScrollTs = -1e9;
      var lastTouchTs = -1e9;
      var lastTabOrFocusTs = -1e9;
      var lastScrollbarDragTs = -1e9;
      var lastProgrammaticScrollTs = -1e9;
      var programmaticScrollJumps = 0;
      var scrollBeforePointerCount = 0;
      var focusBlurEvents = [];
      var domAttributeMutations = 0;
      var unexpectedDataAttributes = new Set();
      var iframeInteraction = {
        attempted: false,
        focused: false,
        typedLength: 0,
        clicked: false,
        pointerTrusted: null,
        keyTrusted: null
      };

      function markAction(t) {
        if (firstActionTs === null) firstActionTs = t;
      }

      function slotForCode(code) {
        var key = String(code || "unknown");
        if (!keySlotMap[key]) {
          keySlotSeq += 1;
          keySlotMap[key] = "k" + String(keySlotSeq);
        }
        return keySlotMap[key];
      }

      document.addEventListener("pointermove", function (ev) {
        var t = performance.now();
        markAction(t);
        if (ev.buttons === 0) {
          lastScrollbarDragTs = -1e9;
        }
        if (pointerMoves.length < MAX_MOVES) {
          var coalesced = typeof ev.getCoalescedEvents === "function" ? ev.getCoalescedEvents().length : 0;
          pointerMoves.push({
            t: Math.round(t * 100) / 100,
            x: Math.round(ev.clientX * 10) / 10,
            y: Math.round(ev.clientY * 10) / 10,
            isTrusted: Boolean(ev.isTrusted),
            coalescedCount: coalesced,
            buttons: ev.buttons || 0
          });
        }
      }, true);

      document.addEventListener("pointerdown", function (ev) {
        var t = performance.now();
        markAction(t);
        if (ev.clientX >= window.innerWidth - 24) {
          lastScrollbarDragTs = t;
        }
        if (t - lastProgrammaticScrollTs <= 250 && t - lastWheelTs > 250) {
          scrollBeforePointerCount += 1;
        }
        var target = ev.target instanceof Element ? ev.target : null;
        activeDown = {
          tDown: Math.round(t * 100) / 100,
          tUp: null,
          x: Math.round(ev.clientX * 10) / 10,
          y: Math.round(ev.clientY * 10) / 10,
          targetTag: target ? target.tagName.toLowerCase() : "unknown",
          targetId: target && target.id ? target.id : "",
          isTrustedDown: Boolean(ev.isTrusted),
          isTrustedUp: null,
          inIframe: false
        };
        pointerClicks.push(activeDown);
      }, true);

      document.addEventListener("pointerup", function (ev) {
        lastScrollbarDragTs = -1e9;
        var t = performance.now();
        if (activeDown && activeDown.tUp === null) {
          activeDown.tUp = Math.round(t * 100) / 100;
          activeDown.isTrustedUp = Boolean(ev.isTrusted);
        }
      }, true);

      document.addEventListener("pointercancel", function () {
        lastScrollbarDragTs = -1e9;
      }, true);

      window.addEventListener("touchstart", function () { lastTouchTs = performance.now(); }, { passive: true, capture: true });
      window.addEventListener("touchmove", function () { lastTouchTs = performance.now(); }, { passive: true, capture: true });

      var SCROLL_KEYS = new Set(["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Space", "Home", "End"]);

      document.addEventListener("keydown", function (ev) {
        var t = performance.now();
        markAction(t);
        lastKeydownTs = t;
        var isErase = ev.key === "Backspace" || ev.key === "Delete";
        var isSelectAll = (ev.ctrlKey || ev.metaKey) && String(ev.key || "").toLowerCase() === "a";
        if (isErase || isSelectAll) lastEraseKeyTs = t;
        var target = ev.target instanceof Element ? ev.target : null;
        var targetTag = target ? target.tagName.toUpperCase() : "";
        var isFormControl =
          targetTag === "INPUT" ||
          targetTag === "TEXTAREA" ||
          targetTag === "SELECT" ||
          Boolean(target && target.isContentEditable);
        if (SCROLL_KEYS.has(ev.code) && !isFormControl) lastScrollKeyTs = t;
        if (ev.key === "Tab") lastTabOrFocusTs = t;
        if (keyEvents.length < MAX_KEYS) {
          keyEvents.push({
            type: "keydown",
            slot: slotForCode(ev.code),
            t: Math.round(t * 100) / 100,
            isTrusted: Boolean(ev.isTrusted),
            targetId: target && target.id ? target.id : "",
            isEraseKey: isErase,
            isSelectAll: isSelectAll
          });
        }
      }, true);

      document.addEventListener("keyup", function (ev) {
        var t = performance.now();
        var isErase = ev.key === "Backspace" || ev.key === "Delete";
        var isSelectAll = (ev.ctrlKey || ev.metaKey) && String(ev.key || "").toLowerCase() === "a";
        var target = ev.target instanceof Element ? ev.target : null;
        if (keyEvents.length < MAX_KEYS) {
          keyEvents.push({
            type: "keyup",
            slot: slotForCode(ev.code),
            t: Math.round(t * 100) / 100,
            isTrusted: Boolean(ev.isTrusted),
            targetId: target && target.id ? target.id : "",
            isEraseKey: isErase,
            isSelectAll: isSelectAll
          });
        }
      }, true);

      document.addEventListener("input", function (ev) {
        var t = performance.now();
        markAction(t);
        var target = ev.target;
        if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
        if (target.type === "checkbox" || target.type === "radio") return;
        var id = target.id || target.name || "input";
        var prevLen = typeof prevInputLengths[id] === "number" ? prevInputLengths[id] : 0;
        var nextLen = target.value.length;
        prevInputLengths[id] = nextLen;
        var clearedToEmpty = nextLen === 0 && (prevLen > 0 || (ev.inputType === "insertReplacementText" || ev.inputType === null));
        inputEvents.push({
          t: Math.round(t * 100) / 100,
          targetId: id,
          inputType: typeof ev.inputType === "string" ? ev.inputType : null,
          isTrusted: Boolean(ev.isTrusted),
          valueLength: nextLen,
          prevValueLength: prevLen,
          clearedToEmpty: clearedToEmpty,
          hadRecentEraseKey: t - lastEraseKeyTs <= 350,
          hadRecentKeydown: t - lastKeydownTs <= 350
        });
      }, true);

      window.addEventListener("wheel", function (ev) {
        var t = performance.now();
        markAction(t);
        lastWheelTs = t;
        lastWheelTrusted = Boolean(ev.isTrusted);
      }, { passive: true, capture: true });

      window.addEventListener("scroll", function () {
        var t = performance.now();
        var curY = window.scrollY || 0;
        var delta = curY - lastScrollY;
        lastScrollY = curY;
        if (delta === 0) return;
        // Recognize smooth-scroll/momentum tails (up to 700ms after wheel/key or
        // chained within 300ms of an authentic scroll frame), scrollbar/touch drags,
        // and Tab/focus-driven scroll-into-view without masking JS scrollBy() jumps.
        var inSmoothTail = t - lastAuthenticScrollTs <= 300;
        var viaWheel = t - lastWheelTs <= 700 || (inSmoothTail && t - lastWheelTs <= 1500);
        var viaScrollKey = t - lastScrollKeyTs <= 700 || (inSmoothTail && t - lastScrollKeyTs <= 1500);
        var viaScrollbarDrag = t - lastScrollbarDragTs <= 1200 || t - lastTouchTs <= 700;
        if (t - lastScrollbarDragTs <= 1200) {
          // Refresh only while consecutive drag-scroll frames keep arriving; expires if idle
          lastScrollbarDragTs = t;
        }
        var viaFocusScroll = t - lastTabOrFocusTs <= 350;
        var authentic = viaWheel || viaScrollKey || viaScrollbarDrag || viaFocusScroll;
        if (authentic) {
          lastAuthenticScrollTs = t;
        } else {
          programmaticScrollJumps += 1;
          lastProgrammaticScrollTs = t;
        }
        if (scrollEvents.length < MAX_SCROLLS) {
          scrollEvents.push({
            t: Math.round(t * 100) / 100,
            scrollY: Math.round(curY),
            deltaY: Math.round(delta),
            viaWheel: viaWheel,
            viaScrollKey: viaScrollKey,
            viaScrollbarDrag: viaScrollbarDrag,
            viaFocusScroll: viaFocusScroll,
            wheelTrusted: viaWheel ? lastWheelTrusted : null
          });
        }
      }, { passive: true, capture: true });

      function recordFocus(type, targetId) {
        if (focusBlurEvents.length >= MAX_FOCUS) return;
        focusBlurEvents.push({
          t: Math.round(performance.now() * 100) / 100,
          type: type,
          targetId: targetId,
          visibilityState: document.visibilityState || "visible"
        });
      }

      window.addEventListener("focus", function () { recordFocus("window-focus", "window"); });
      window.addEventListener("blur", function () { recordFocus("window-blur", "window"); });
      document.addEventListener("visibilitychange", function () { recordFocus("visibility-change", "document"); });
      document.addEventListener("focusin", function (ev) {
        var target = ev.target instanceof Element ? ev.target : null;
        recordFocus("field-focus", target && target.id ? target.id : "");
      }, true);
      document.addEventListener("focusout", function (ev) {
        var target = ev.target instanceof Element ? ev.target : null;
        recordFocus("field-blur", target && target.id ? target.id : "");
      }, true);

      window.addEventListener("message", function (ev) {
        if (ev.origin !== window.location.origin) return;
        if (ev.data && ev.data.type === "shield-iframe-telemetry") {
          if (ev.data.payload) {
            iframeInteraction = ev.data.payload;
          }
          if (ev.data.keyEvent && keyEvents.length < MAX_KEYS) {
            var ke = ev.data.keyEvent;
            var relT = Math.max(0, Math.round((ke.absT - performance.timeOrigin) * 100) / 100);
            markAction(relT);
            keyEvents.push({
              type: ke.type,
              slot: ke.slot,
              t: relT,
              isTrusted: Boolean(ke.isTrusted),
              targetId: ke.targetId || "iframe-code",
              isEraseKey: Boolean(ke.isEraseKey),
              isSelectAll: Boolean(ke.isSelectAll)
            });
          }
          if (ev.data.inputEvent) {
            var ie = ev.data.inputEvent;
            var relInT = Math.max(0, Math.round((ie.absT - performance.timeOrigin) * 100) / 100);
            markAction(relInT);
            inputEvents.push({
              t: relInT,
              targetId: ie.targetId || "iframe-code",
              inputType: ie.inputType,
              isTrusted: Boolean(ie.isTrusted),
              valueLength: ie.valueLength,
              prevValueLength: ie.prevValueLength,
              clearedToEmpty: Boolean(ie.clearedToEmpty),
              hadRecentEraseKey: Boolean(ie.hadRecentEraseKey),
              hadRecentKeydown: Boolean(ie.hadRecentKeydown)
            });
          }
          if (ev.data.clickEvent) {
            var ce = ev.data.clickEvent;
            var relDown = Math.max(0, Math.round((ce.absDown - performance.timeOrigin) * 100) / 100);
            var relUp = ce.absUp === null ? null : Math.max(0, Math.round((ce.absUp - performance.timeOrigin) * 100) / 100);
            markAction(relDown);
            pointerClicks.push({
              tDown: relDown,
              tUp: relUp,
              x: ce.x,
              y: ce.y,
              targetTag: ce.targetTag || "button",
              targetId: ce.targetId || "iframe-confirm",
              isTrustedDown: Boolean(ce.isTrustedDown),
              isTrustedUp: ce.isTrustedUp === null ? null : Boolean(ce.isTrustedUp),
              inIframe: true
            });
          }
        }
      });

      // Observation footprint: detect unexpected DOM attribute injections
      try {
        var observer = new MutationObserver(function (mutations) {
          for (var i = 0; i < mutations.length; i++) {
            var m = mutations[i];
            if (m.type !== "attributes" || !(m.target instanceof Element)) continue;
            if (m.target.id === "shield-status") continue;
            domAttributeMutations += 1;
            var attrName = m.attributeName || "";
            if (/^data-/i.test(attrName) || /^aria-/i.test(attrName)) {
              unexpectedDataAttributes.add(attrName);
            }
          }
        });
        observer.observe(document.documentElement, { attributes: true, subtree: true });
      } catch (_) {}

      // Form submission handler
      formEl.addEventListener("submit", async function (ev) {
        ev.preventDefault();
        clearInterval(runtimeTrapTimer);
        var submitTs = performance.now();
        var postInteractionRuntimeTrap = runRuntimeEnableTrap();
        var workerConsistency = await workerPromise;
        var permissions = await permissionsPromise;

        var windowChurn = focusBlurEvents.filter(function (e) {
          return e.type === "window-focus" || e.type === "window-blur" || e.type === "visibility-change";
        }).length;

        var payload = {
          sessionId: SESSION_ID,
          submittedAt: new Date().toISOString(),
          protocol: {
            runtimeEnableTrap: {
              initial: initialRuntimeTrap,
              duringSession: duringSessionRuntimeTrap,
              postInteraction: postInteractionRuntimeTrap,
              triggered:
                initialRuntimeTrap.triggered ||
                duringSessionRuntimeTrap.triggered ||
                postInteractionRuntimeTrap.triggered
            },
            webdriver: collectWebdriver(),
            automationGlobals: collectAutomationGlobals(),
            nativeFunctionIntegrity: collectNativeIntegrity(),
            workerConsistency: workerConsistency
          },
          environment: {
            webgl: collectWebglAndCanvas(),
            windowGeometry: collectWindowGeometry(),
            permissions: permissions,
            browserSurface: collectBrowserSurface()
          },
          behavioral: {
            pageLoadTs: Math.round(PAGE_LOAD_TS * 100) / 100,
            firstActionTs: firstActionTs === null ? null : Math.round(firstActionTs * 100) / 100,
            submitTs: Math.round(submitTs * 100) / 100,
            pointerMoves: pointerMoves,
            pointerClicks: pointerClicks,
            keyEvents: keyEvents,
            inputEvents: inputEvents,
            scrollEvents: scrollEvents,
            iframeInteraction: iframeInteraction
          },
          observation: {
            focusBlurEvents: focusBlurEvents,
            programmaticScrollJumps: programmaticScrollJumps,
            scrollBeforePointerCount: scrollBeforePointerCount,
            domAttributeMutations: domAttributeMutations,
            unexpectedDataAttributes: Array.from(unexpectedDataAttributes),
            focusBlurChurnCount: windowChurn
          }
        };

        var endpoint = SHIELD_MODE === "human" ? "/api/baseline" : "/api/report";
        statusEl.textContent = "Submitting local probe report...";
        try {
          var resp = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
          });
          var body = await resp.json();
          if (SHIELD_MODE === "human") {
            statusEl.textContent =
              "Human baseline captured (anonymous stats only).\\n" +
              "Hard tells passed: " + String(body.baseline && body.baseline.hardTellsPassed) + "\\n" +
              "Saved to: " + String(body.savedPath || "(in memory)");
          } else if (body && body.scorecard) {
            statusEl.textContent =
              "Scorecard recorded: verdict=" + body.scorecard.verdict +
              " | hard_tells_failed=" + body.scorecard.hardTellsFailed +
              " | env_flags=" + (body.scorecard.environmentFailures + body.scorecard.environmentWarnings) +
              " | behavioral=" + body.scorecard.behavioralScore + "/100";
          } else {
            statusEl.textContent = "Probe submitted.";
          }
          document.body.setAttribute("data-shield-complete", "true");
        } catch (err) {
          statusEl.textContent = "Error submitting local probe report: " + String(err);
        }
      });
    })();
  </script>
</body>
</html>
`;
}
