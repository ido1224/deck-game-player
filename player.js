// The browser player (Game Maker 1): loads a pack, runs the WebAssembly engine (gm.js) every
// animation frame, and draws its 320x240 frame on the canvas with crisp pixels. Keys: arrows,
// Enter, Esc, letters (runes) and Backspace, as on the deck; on-screen keys on touch screens.
// Keys held down count too (the sledge chase, D38): A/D or the arrows steer, W pushes, S brakes.
(() => {
  "use strict";

  const W = 320, H = 240;
  const KEY = { up: 1, down: 2, left: 4, right: 8, a: 16, b: 32, erase: 64 };
  const CODES = {
    ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
    Enter: "a", Escape: "b", Backspace: "erase",
  };
  // Held keys (gm_tick's `held`), by KeyboardEvent.code so a layout or Caps Lock doesn't matter.
  const HELD = { left: 1, right: 2, push: 4, brake: 8 };
  const HELD_CODES = {
    ArrowLeft: "left", KeyA: "left", ArrowRight: "right", KeyD: "right",
    ArrowUp: "push", KeyW: "push", ArrowDown: "brake", KeyS: "brake",
  };
  // The on-screen d-pad holds these too.
  const PAD_HELD = { left: "left", right: "right", up: "push", down: "brake" };
  const SAVE_PREFIX = "gm-save:";

  const $ = (id) => document.getElementById(id);
  const canvas = $("screen"), ctx2d = canvas.getContext("2d");
  const image = ctx2d.createImageData(W, H);

  let gm = null;           // the wasm module
  let packDir = "";        // "/packs/<id>"
  let bundled = "";        // the bundled pack's name, when that's what's playing
  let running = false;
  let keys = 0, text = "";
  const heldKeys = new Set();   // keyboard codes down now
  const heldPads = new Map();   // on-screen pads down now: pointerId -> held name
  let fightShown = null;
  let last = 0;
  let hintsShown = "";

  // ---- Sound: the deck's speaker as a Web Audio square wave, notes queued one after another.
  const sound = {
    ctx: null, on: localStorage.getItem("gm-sound") !== "off", end: 0, voices: [],
    wake() {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        this.ctx = new AC();
      }
      if (this.ctx.state === "suspended") this.ctx.resume();
    },
    tone(hz, ms, volume) {
      if (!this.ctx || !this.on) return;
      const t = Math.max(this.ctx.currentTime, this.end), d = ms / 1000;
      this.end = t + d;
      if (!hz) return;  // a rest
      const osc = this.ctx.createOscillator(), gain = this.ctx.createGain();
      osc.type = "square";
      osc.frequency.value = hz;
      gain.gain.value = 0.12 * Math.min(volume, 100) / 100;
      osc.connect(gain).connect(this.ctx.destination);
      osc.start(t);
      osc.stop(t + d);
      this.voices.push(osc);
      osc.onended = () => { this.voices = this.voices.filter((v) => v !== osc); };
    },
    stop() {
      for (const v of this.voices) { try { v.stop(); } catch (_) { /* already stopped */ } }
      this.voices = [];
      this.end = 0;
    },
  };

  // ---- Passing strings and bytes into the engine.
  function withString(s, fn) {
    const p = gm.stringToNewUTF8(s);
    try { return fn(p); } finally { gm._free(p); }
  }
  function addFile(path, bytes) {
    const p = gm._malloc(Math.max(bytes.length, 1));
    gm.HEAPU8.set(bytes, p);
    withString(path, (sp) => gm._gm_add_file(sp, p, bytes.length));
    gm._free(p);
  }
  const str = (p) => gm.UTF8ToString(p);
  const hex = (n) => (n >>> 0).toString(16).padStart(8, "0");

  function b64(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function unb64(s) {
    const bin = atob(s), out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; ++i) out[i] = bin.charCodeAt(i);
    return out;
  }

  // ---- Loading a pack: {relative path: bytes}. The pack's id names its folder.
  function packId(files) {
    try {
      const id = JSON.parse(new TextDecoder().decode(files["pack.json"])).id;
      if (/^[a-z0-9_-]{1,32}$/.test(id)) return id;
    } catch (_) { /* the engine reports a broken pack.json itself */ }
    return "pack";
  }

  function load(files, name) {
    gm._gm_clear_files();
    packDir = "/packs/" + packId(files);
    bundled = name || "";
    for (const [rel, bytes] of Object.entries(files)) addFile(packDir + "/" + rel, bytes);
    // Saves kept from earlier visits (only saves/: the pack itself always comes from the files).
    for (let i = 0; i < localStorage.length; ++i) {
      const k = localStorage.key(i);
      if (k.startsWith(SAVE_PREFIX + packDir + "/saves/")) addFile(k.slice(SAVE_PREFIX.length), unb64(localStorage.getItem(k)));
    }
    $("check").disabled = !(bundled && window.GM_REPLAYS && window.GM_REPLAYS[bundled]);
    begin(true);
  }

  function begin(resume) {
    sound.stop();
    const ok = withString(packDir, (p) => gm._gm_begin(p, resume ? 1 : 0, 1));
    if (!ok) {
      running = false;
      showOverlay("Can't play this pack:\n" + str(gm._gm_error()), null, true);
      $("title").textContent = "Game Maker player";
      $("hints").textContent = "";
      return false;
    }
    hideOverlay();
    const title = str(gm._gm_title()) || str(gm._gm_pack_id());
    $("title").textContent = title;
    document.title = title + " · Game Maker player";
    gm._gm_render(1);
    draw();
    running = true;
    last = performance.now();
    return true;
  }

  // ---- The frame loop: one engine tick per animation frame with the real time since the last one.
  function draw() {
    image.data.set(new Uint8Array(gm.HEAPU8.buffer, gm._gm_pixels(), W * H * 4));
    ctx2d.putImageData(image, 0, 0);
  }

  function frame(now) {
    requestAnimationFrame(frame);
    if (!running) return;
    const dt = Math.min(Math.max(Math.round(now - last), 0), 100);  // a hidden tab doesn't jump ahead
    last = now;
    const k = keys, t = text;
    keys = 0;
    text = "";
    withString(t, (p) => gm._gm_tick(dt, k, p, heldMask()));
    if (gm._gm_render(0)) draw();
    const h = str(gm._gm_hints());
    if (h !== hintsShown) $("hints").textContent = hintsShown = h;
    const fight = str(gm._gm_fight_type());
    if (fight !== fightShown) {
      fightShown = fight;
      document.body.dataset.fight = fight;  // style.css shows the sledge's J/K/L pads
      fit();
    }
    if (gm._gm_wants_quit()) {  // "Quit" in the game's menu: save, as the deck does
      running = false;
      const saved = gm._gm_save();
      sound.stop();
      showOverlay(saved ? "Game saved." : "Couldn't save: " + str(gm._gm_error()), () => begin(true), !saved);
    }
  }

  // ---- Keys.
  function heldMask() {
    let m = 0;
    for (const c of heldKeys) m |= HELD[HELD_CODES[c]];
    for (const n of heldPads.values()) m |= HELD[n];
    return m;
  }
  addEventListener("keyup", (e) => heldKeys.delete(e.code));
  addEventListener("blur", () => { heldKeys.clear(); heldPads.clear(); });  // a key let go in another window
  function press(name) {
    sound.wake();
    keys |= KEY[name];
  }
  addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target instanceof HTMLButtonElement && (e.key === "Enter" || e.key === " ")) return;
    if (!$("overlay").hidden) {
      if (e.key === "Enter" && overlayAction) { e.preventDefault(); $("overlay-button").click(); }
      return;
    }
    if (HELD_CODES[e.code]) heldKeys.add(e.code);
    const name = CODES[e.key];
    if (name) {
      e.preventDefault();
      press(name);
    } else if (/^[a-zA-Z]$/.test(e.key)) {
      sound.wake();
      if (text.length < 7) text += e.key.toLowerCase();
    }
  });
  for (const b of document.querySelectorAll("#pads button[data-letter]")) {
    // J/K/L (the sledge): typed once per touch, as on a keyboard.
    b.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      sound.wake();
      if (text.length < 7) text += b.dataset.letter;
    });
  }
  for (const b of document.querySelectorAll("#pads button[data-key]")) {
    b.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      press(b.dataset.key);
      if (PAD_HELD[b.dataset.key]) heldPads.set(e.pointerId, PAD_HELD[b.dataset.key]);
      // Held: repeat like a held key on the deck (first after 300 ms, then every 120 ms).
      let timer = setTimeout(function again() { press(b.dataset.key); timer = setTimeout(again, 120); }, 300);
      const up = () => { clearTimeout(timer); heldPads.delete(e.pointerId); b.removeEventListener("pointerup", up); b.removeEventListener("pointerleave", up); };
      b.addEventListener("pointerup", up);
      b.addEventListener("pointerleave", up);
    });
  }

  // ---- The overlay (errors, "Game saved").
  let overlayAction = null;
  function showOverlay(msg, action, error) {
    overlayAction = action;
    $("overlay-text").textContent = msg;
    $("overlay").classList.toggle("error", !!error);
    $("overlay-button").hidden = !action;
    $("overlay").hidden = false;
  }
  function hideOverlay() {
    $("overlay").hidden = true;
    overlayAction = null;
  }
  $("overlay-button").addEventListener("click", () => { if (overlayAction) overlayAction(); });

  // ---- Toolbar.
  function setStatus(msg, bad) {
    $("status").textContent = msg;
    $("status").classList.toggle("bad", !!bad);
  }
  function updateMute() { $("mute").textContent = sound.on ? "Sound on" : "Sound off"; }
  $("mute").addEventListener("click", () => {
    sound.on = !sound.on;
    localStorage.setItem("gm-sound", sound.on ? "on" : "off");
    if (!sound.on) sound.stop(); else sound.wake();
    updateMute();
  });
  $("new-game").addEventListener("click", () => { if (packDir) { begin(false); setStatus(""); } });

  $("pick-folder").addEventListener("change", async (e) => {
    const list = [...e.target.files];
    e.target.value = "";
    // The folder holding pack.json: the shortest such path wins.
    const top = list.map((f) => f.webkitRelativePath).filter((p) => /(^|\/)pack\.json$/.test(p))
      .sort((a, b) => a.length - b.length)[0];
    if (!top) return setStatus("No pack.json in that folder.", true);
    const base = top.slice(0, -"pack.json".length), files = {};
    for (const f of list) {
      if (f.webkitRelativePath.startsWith(base)) files[f.webkitRelativePath.slice(base.length)] = new Uint8Array(await f.arrayBuffer());
    }
    setStatus("");
    load(files);
  });

  $("pick-zip").addEventListener("change", async (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    try {
      const all = await unzip(new Uint8Array(await f.arrayBuffer()));
      const top = Object.keys(all).filter((p) => /(^|\/)pack\.json$/.test(p)).sort((a, b) => a.length - b.length)[0];
      if (!top) return setStatus("No pack.json in that zip.", true);
      const base = top.slice(0, -"pack.json".length), files = {};
      for (const [p, bytes] of Object.entries(all)) if (p.startsWith(base)) files[p.slice(base.length)] = bytes;
      setStatus("");
      load(files);
    } catch (err) {
      setStatus("Can't read that zip: " + err.message, true);
    }
  });

  // Plays the bundled pack's replays (16 ms frames, no sound) and compares each hash with the one
  // the tests, the simulator and the deck end on. Then the game continues from its save.
  function checkReplay() {
    running = false;
    gm._gm_save();
    sound.stop();
    const results = [];
    for (const [name, script] of Object.entries(window.GM_REPLAYS[bundled])) {
      const t0 = performance.now();
      const ok = withString(packDir, (pd) => withString(script, (sp) => gm._gm_replay(pd, sp)));
      const r = { name, ok: !!ok, ms: Math.round(performance.now() - t0), frames: gm._gm_replay_frames(),
        hash: hex(gm._gm_hash()), expected: hex(gm._gm_replay_expected()) };
      if (!ok) r.error = str(gm._gm_error());
      else r.match = r.hash === r.expected;
      results.push(r);
    }
    const bad = results.find((r) => !r.ok || !r.match);
    setStatus(results.map((r) => !r.ok ? `${r.name}: stopped: ${r.error}` :
      `${r.name}: ${(r.frames * 0.016).toFixed(1)} s of play in ${r.ms} ms, hash ${r.hash} ` + (r.match ? "✓" : `✗ (expected ${r.expected})`)).join(" · ") +
      (bad ? "" : " — the same as the deck and the simulator"), !!bad);
    // For the headless page test: the first (the demo's play-through), and all of them.
    window.gmReplayResult = Object.assign({}, results[0], { all: results });
    begin(true);
    return results;
  }
  $("check").addEventListener("click", checkReplay);
  // A clicked button gives the keys back to the game: otherwise Enter would click it again
  // (a second "New game") instead of talking. Tab still reaches the buttons from the keyboard.
  for (const b of document.querySelectorAll("header button, #overlay-button")) b.addEventListener("click", () => b.blur());
  for (const i of document.querySelectorAll("header input")) i.addEventListener("change", () => document.activeElement.blur());

  // ---- Scale: the largest whole number that fits (crisp pixels); fractional on small phones.
  function fit() {
    const pads = getComputedStyle($("pads")).display !== "none" ? (fightShown === "sledge" ? 280 : 220) : 0;
    const room = Math.min(innerWidth - 30, (innerHeight - 150 - pads) * W / H);
    const s = room >= W ? Math.floor(room / W) : Math.max(room / W, 0.5);
    canvas.style.width = W * s + "px";
    canvas.style.height = H * s + "px";
  }
  addEventListener("resize", fit);

  // ---- Start: the engine, then the pack named in the address (?pack=demo), else the first bundled one.
  fit();
  updateMute();
  createGm({
    onTone: (hz, ms, vol) => sound.tone(hz, ms, vol),
    onStop: () => sound.stop(),
    onSaved: (path, bytes) => {
      try { localStorage.setItem(SAVE_PREFIX + path, b64(bytes)); } catch (_) { setStatus("The browser didn't keep the save.", true); }
    },
  }).then((m) => {
    gm = m;
    window.gmDebug = { sledgeX: () => gm._gm_sledge_x() };  // for the headless page test
    const packs = window.GM_PACKS || {};
    const want = new URLSearchParams(location.search).get("pack");
    const name = packs[want] ? want : Object.keys(packs)[0];
    if (name) {
      const files = {};
      for (const [rel, data] of Object.entries(packs[name])) files[rel] = unb64(data);
      load(files, name);
    } else {
      showOverlay("Open a pack: a folder or a .zip with a pack.json.", null, false);
    }
    requestAnimationFrame(frame);
    if (new URLSearchParams(location.search).has("check") && !$("check").disabled) checkReplay();
  }).catch((err) => showOverlay("The engine didn't start:\n" + err, null, true));

  // ---- A small zip reader (stored and deflated entries) for "Open .zip".
  async function unzip(buf) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); --i) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("not a zip file");
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const out = {};
    for (let n = 0; n < count; ++n) {
      if (dv.getUint32(p, true) !== 0x02014b50) throw new Error("broken directory");
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
      const nameLen = dv.getUint16(p + 28, true), extra = dv.getUint16(p + 30, true), comment = dv.getUint16(p + 32, true);
      const local = dv.getUint32(p + 42, true);
      const name = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nameLen));
      p += 46 + nameLen + extra + comment;
      if (name.endsWith("/")) continue;
      const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
      const data = buf.subarray(start, start + csize);
      if (method === 0) out[name] = data.slice();
      else if (method === 8) out[name] = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer());
      else throw new Error(`${name}: compression ${method} isn't supported`);
    }
    return out;
  }
})();
