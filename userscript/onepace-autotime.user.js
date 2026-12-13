// ==UserScript==
// @name         One Pace Tracker – Auto-Zeit
// @namespace    https://mowdow.github.io/onepace-tracker/
// @version      2.0.0
// @description  Verbindet den eingebetteten Drive-Player mit dem One Pace Tracker: Zeit speichern/springen, Vollbild beim Start, Leiste automatisch ausblenden.
// @match        https://youtube.googleapis.com/embed/*
// @match        https://www.youtube.com/embed/*
// @match        https://drive.google.com/file/*
// @grant        none
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/MowDow/onepace-tracker/main/userscript/onepace-autotime.user.js
// @downloadURL  https://raw.githubusercontent.com/MowDow/onepace-tracker/main/userscript/onepace-autotime.user.js
// ==/UserScript==

// Aufbau des Drive-Players (geprüft am echten Player):
//   Tracker (mowdow.github.io)
//     └─ Drive-Seite (drive.google.com/file/…/preview)   ← hier liegt die sichtbare Leiste (Play, ±10 s, 1x, Vollbild)
//          └─ YouTube-Player (youtube.googleapis.com, controls=0)   ← hier liegt das eigentliche Video
// Deshalb läuft dieses Script in beiden Ebenen mit unterschiedlichen Aufgaben.

(function () {
  "use strict";
  const TRACKER = "https://mowdow.github.io";   // Nachrichten gehen nur an diese Seite
  const VERSION = "2.0.0";
  if (window.top === window) return;              // nur eingebettet (im Tracker) aktiv
  if (location.hostname === "drive.google.com") driveMain(); else ytMain();

  // =====================================================================
  //  YouTube-Ebene: Video, Zeit melden, springen, abspielen
  // =====================================================================
  function ytMain() {
    let video = null;
    let armed = false;       // erst melden, wenn der Tracker geantwortet hat (sonst würde 0:00 den Stand überschreiben)
    let pendingSeek = null;
    let lastSent = 0;

    // Firefox isoliert Userscripts: Funktionen, die die Seite an Elemente hängt, sind nur über wrappedJSObject sichtbar
    const ytp = () => {
      const el = document.getElementById("movie_player");
      if (!el) return null;
      const cands = [];
      try { if (el.wrappedJSObject) cands.push(el.wrappedJSObject); } catch (e) {}
      cands.push(el);
      for (const c of cands) { try { if (typeof c.seekTo === "function" && typeof c.playVideo === "function") return c; } catch (e) {} }
      return null;
    };
    const send = (msg) => {
      try { window.top.postMessage(Object.assign({ src: "onepace-us", v: 1, ver: VERSION, part: "yt", api: !!ytp() }, msg), TRACKER); } catch (e) {}
    };
    function isPlaying() {
      if ([...document.querySelectorAll("video")].some((v) => !v.paused && !v.ended)) return true;
      const mp = document.getElementById("movie_player");
      if (mp && mp.classList.contains("playing-mode")) return true;
      const p = ytp();
      try { if (p && typeof p.getPlayerState === "function" && p.getPlayerState() === 1) return true; } catch (e) {}
      return false;
    }

    window.addEventListener("message", (e) => {
      if (e.origin !== TRACKER) return;
      const d = e.data;
      if (!d || d.src !== "onepace-tr") return;
      if (d.type === "seek") {
        armed = true;
        if (d.t > 2) { pendingSeek = d.t; trySeek(false); }
      } else if (d.type === "play") {
        tryPlay();
      } else if (d.type === "diag") {
        send({ type: "diag-info", info: diag() });
      } else if (d.type === "resume" && d.t >= 0) {
        armed = true;
        resumeAt(d.t);
      }
    });

    // Läuft das Video? → an die Drive-Ebene weitergeben (die blendet die Leiste aus)
    let lastRelay = null, lastRelayAt = 0;
    setInterval(() => {
      const playing = isPlaying();
      if (playing !== lastRelay || Date.now() - lastRelayAt > 2000) {
        lastRelay = playing; lastRelayAt = Date.now();
        try { window.parent.postMessage({ src: "onepace-yt", type: "yt-state", playing }, "https://drive.google.com"); } catch (e) {}
      }
    }, 250);

    // Vor dem ersten Play landet der Tipp hier (nicht in Drives Ebene) → Drive soll im selben Moment Vollbild machen
    let hasPlayed = false, firstTapSent = false;
    const onFirstTap = (ev) => {
      if (!ev.isTrusted || hasPlayed || firstTapSent) return;
      if (ev.type === "keydown" && ![" ", "k", "Enter"].includes(ev.key)) return;
      if (isPlaying()) return;
      firstTapSent = true;
      try { window.parent.postMessage({ src: "onepace-yt", type: "first-tap" }, "https://drive.google.com"); } catch (e) {}
    };
    window.addEventListener("pointerup", onFirstTap, true);
    window.addEventListener("click", onFirstTap, true);
    window.addEventListener("keydown", onFirstTap, true);

    function seekNow(t) {
      const mp = ytp();
      try { if (mp) mp.seekTo(t, true); else if (video) video.currentTime = t; } catch (e) {}
    }

    // "Ab X weiterschauen": an die Stelle springen und abspielen
    let resumeTimer = null;
    function resumeAt(t) {
      pendingSeek = null;
      send({ type: "resume-ack", t });
      clearInterval(resumeTimer);
      let tries = 0;
      const step = () => {
        tries++;
        const cur = video ? video.currentTime : 0;
        const atSpot = Math.abs(cur - t) < 4;
        if ((atSpot && video && !video.paused) || tries > 16) {
          clearInterval(resumeTimer);
          send({ type: "resumed", ok: atSpot, playing: !!(video && !video.paused), cur: video ? video.currentTime : -1, t });
          return;
        }
        const mp = ytp();
        try {
          if (!atSpot) seekNow(t);
          if (mp && typeof mp.playVideo === "function") mp.playVideo();
          else if (video) video.play().catch(() => {});
        } catch (e) {}
      };
      step();
      resumeTimer = setInterval(step, 500);
    }

    // Nächste Folge automatisch starten (kann vom Browser blockiert werden – dann passiert einfach nichts)
    let playTimer = null;
    function tryPlay() {
      clearInterval(playTimer);
      let tries = 0;
      playTimer = setInterval(() => {
        tries++;
        if ((video && !video.paused) || tries > 30) { clearInterval(playTimer); return; }
        try {
          const mp = ytp();
          if (mp) mp.playVideo();
          else if (video) video.play().catch(() => {});
        } catch (e) {}
      }, 500);
    }

    // final=true beim ersten "playing": dann bleibt die Stelle sicher, auch wenn der Player beim Start zurücksetzt
    function trySeek(final) {
      if (!video || pendingSeek == null || video.readyState < 1) return;
      if (Math.abs(video.currentTime - pendingSeek) > 3) seekNow(pendingSeek);
      if (final) pendingSeek = null;
    }

    function report(paused) {
      if (!armed || !video) return;
      const t = video.currentTime, d = video.duration;
      if (!isFinite(t) || t < 2) return;
      send({ type: "pos", t, d: isFinite(d) ? d : 0, paused: !!paused });
      lastSent = Date.now();
    }

    function attach(v) {
      video = v;
      v.addEventListener("loadedmetadata", () => trySeek(false));
      v.addEventListener("playing", () => trySeek(true));
      v.addEventListener("play", () => { hasPlayed = true; });
      v.addEventListener("pause", () => { if (!v.ended) report(true); });
      v.addEventListener("seeked", () => { if (v.paused) report(true); });
      v.addEventListener("timeupdate", () => { if (!v.paused && Date.now() - lastSent > 10000) report(false); });
      v.addEventListener("ended", () => send({ type: "ended", d: v.duration }));
      document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") report(true); });
      window.addEventListener("pagehide", () => report(true));
      send({ type: "ready" });
      setTimeout(() => { armed = true; }, 5000);
    }

    function diag() {
      const mp = document.getElementById("movie_player");
      const yn = (x) => (x ? "ja" : "nein");
      return [`YT v${VERSION}`, `Player:${yn(mp)}`, `Videos:${document.querySelectorAll("video").length}`, `spielt:${yn(isPlaying())}`,
        `Steuerung:${yn(ytp())}`].join(" | ");
    }

    send({ type: "hello" });   // sofort melden, auch bevor das Video-Element existiert
    const find = () => {
      const v = document.querySelector("video");
      if (v && v !== video) attach(v);
    };
    find();
    new MutationObserver(find).observe(document.documentElement, { childList: true, subtree: true });
  }

  // =====================================================================
  //  Drive-Ebene: Leiste ausblenden + Vollbild beim ersten Play
  // =====================================================================
  function driveMain() {
    let fsPref = false;          // Schalter "Beim ersten Play Vollbild" (vom Tracker)
    let fsMode = false;          // Tracker hat sein Ersatz-Vollbild aktiv
    let playing = false, ytSeen = false, everPlayed = false, fsTried = false, prefsSeen = false;
    let lastInput = Date.now(), inputDelay = 3000, lastHideAt = 0;

    const send = (msg) => {
      try { window.top.postMessage(Object.assign({ src: "onepace-us", v: 1, ver: VERSION, part: "drive" }, msg), TRACKER); } catch (e) {}
    };
    // Drives Bedien-Ebene über dem Video (enthält Leiste, großen Play-Knopf, Abdunklung)
    const overlay = () => document.querySelector("section[data-scrim-hide-timeout-ms]");
    // die Leiste selbst (Zeitleiste + Knöpfe)
    const inBar = (t) => !!(t && t.closest && t.closest("[data-fullscreen-control-supported]:not(section)"));
    // Drives Vollbild-Knopf: Tastenkürzel (f) steht in allen Sprachen im Label
    const fsBtn = () => [...document.querySelectorAll("button[aria-pressed]")]
      .find((b) => /\(f\)/i.test(b.getAttribute("data-aria-label-off") || b.getAttribute("aria-label") || ""));
    const isFs = () => !!(document.fullscreenElement || document.webkitFullscreenElement) || (fsBtn() && fsBtn().getAttribute("aria-pressed") === "true");
    const overlayShown = () => {
      const ov = overlay(); if (!ov) return false;
      const cs = getComputedStyle(ov);
      return cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity || "1") > 0.05;
    };
    // offenes Menü (Einstellungen, Geschwindigkeit …) → nicht ausblenden
    const menuOpen = () => [...document.querySelectorAll("[role=menu],[role=listbox]")].some((m) => {
      if (!m.offsetHeight) return false;
      const cs = getComputedStyle(m);
      return cs.visibility !== "hidden" && parseFloat(cs.opacity || "1") > 0.05;
    });
    // Drive glauben lassen, Finger/Maus hätten den Player verlassen → Drive blendet seine Leiste selbst aus
    function hideNow() {
      const ov = overlay(); if (!ov) return;
      lastHideAt = Date.now();
      for (const t of ["pointerleave", "mouseleave", "pointerout", "mouseout"]) {
        const opts = { bubbles: t.endsWith("out"), cancelable: false, relatedTarget: null, pointerType: "mouse" };
        try { ov.dispatchEvent(t.startsWith("pointer") ? new PointerEvent(t, opts) : new MouseEvent(t, opts)); } catch (e) {}
      }
    }
    // Leiste wieder einblenden: Drive glauben lassen, der Finger/Zeiger sei wieder über dem Player
    let revealN = 0;
    function revealNow() {
      const ov = overlay(); if (!ov) return;
      // jedes Mal eine andere Stelle – Drive ignoriert "Bewegungen" an derselben Position
      revealN = (revealN + 1) % 7;
      const r = ov.getBoundingClientRect();
      const x = r.left + r.width * (0.3 + 0.06 * revealN), y = r.top + r.height * (0.35 + 0.04 * revealN);
      for (const t of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) {
        const opts = { bubbles: !t.endsWith("enter"), cancelable: true, clientX: x, clientY: y, screenX: x, screenY: y, movementX: 7, movementY: 5, pointerType: "mouse" };
        try { ov.dispatchEvent(t.startsWith("pointer") ? new PointerEvent(t, opts) : new MouseEvent(t, opts)); } catch (e) {}
      }
    }
    function noteInput(onBar) { lastInput = Date.now(); inputDelay = onBar ? 2000 : 3000; }

    // Wächter: läuft + seit der letzten Eingabe 2 s (Leiste/Start) bzw. 3 s (sonst) → Leiste weg
    setInterval(() => {
      if (!playing || menuOpen()) return;
      if (Date.now() - lastInput < inputDelay) return;
      if (overlayShown() && Date.now() - lastHideAt > 500) hideNow();
    }, 200);

    // Eingaben mitverfolgen. Einzige Ausnahme: Tipp bei ausgeblendeter Leiste während das Video läuft →
    // dieser Tipp blendet nur die Leiste ein (Drive würde sonst den unsichtbaren Pause-Knopf auslösen).
    let swallowUntil = 0;
    const swallowing = (ev) => {
      if (Date.now() >= swallowUntil) return false;
      ev.preventDefault(); ev.stopImmediatePropagation();
      if (ev.type === "click") swallowUntil = 0;
      else if (/up$|end$/.test(ev.type)) swallowUntil = Math.min(swallowUntil, Date.now() + 300);
      return true;
    };
    const onDown = (ev) => {
      if (swallowing(ev)) return;
      if (ev.isTrusted && playing && !overlayShown()) {
        swallowUntil = Date.now() + 1500;
        ev.preventDefault(); ev.stopImmediatePropagation();
        revealNow(); noteInput(false);
        return;
      }
      noteInput(inBar(ev.target));
    };
    const onMove = (ev) => {
      if (ev.pointerType && ev.pointerType !== "mouse") return;
      if (!ev.movementX && !ev.movementY) return;
      noteInput(false);
    };
    const onUp = (ev) => { if (swallowing(ev)) return; if (inBar(ev.target)) noteInput(true); };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("touchstart", onDown, { capture: true, passive: false });
    window.addEventListener("touchend", onUp, { capture: true, passive: false });
    window.addEventListener("mouseup", onUp, true);
    window.addEventListener("keydown", () => noteInput(true), true);
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);

    // Vollbild beim ersten Play: im selben Klick Drives eigenen Vollbild-Knopf drücken (echtes Vollbild, Symbol stimmt).
    // Klappt das nicht (z. B. Safari), springt nach 1 s das Ersatz-Vollbild des Trackers ein.
    window.addEventListener("click", (ev) => {
      if (swallowing(ev)) return;
      const fb = fsBtn();
      // Im Ersatz-Vollbild des Trackers: Vollbild-Knopf beendet dieses
      if (fsMode && fb && ev.target && fb.contains(ev.target)) {
        ev.preventDefault(); ev.stopImmediatePropagation();
        send({ type: "fs-exit" });
        return;
      }
      if (!ev.isTrusted) return;
      if (fb && fb.contains(ev.target)) return;            // Nutzer drückt selbst Vollbild
      if (ev.target && ev.target.closest && ev.target.closest('[aria-label*="Pop" i], a[href]')) return;  // "In neuem Fenster öffnen" o. Ä.
      firstStartFs();
    }, true);
    function firstStartFs() {
      if (!fsPref || fsTried || everPlayed || playing) return;
      fsTried = true;
      const fb = fsBtn();
      if (fb && fb.getAttribute("aria-pressed") !== "true") { try { fb.click(); } catch (e) {} }
      setTimeout(() => { if (!isFs()) send({ type: "fs-request" }); }, 1000);   // Ersatz: Tracker-Vollbild
    }

    // Nachrichten: YouTube-Ebene (läuft?) und Tracker (Einstellungen, Vollbild, Diagnose)
    window.addEventListener("message", (e) => {
      const d = e.data;
      if (!d) return;
      if (d.src === "onepace-yt" && d.type === "first-tap" && /youtube/.test(e.origin)) { firstStartFs(); return; }
      if (d.src === "onepace-yt" && d.type === "yt-state" && /youtube/.test(e.origin)) {
        ytSeen = true;
        if (d.playing && !playing) { noteInput(true); everPlayed = true; }   // Start → nach 2 s weg
        playing = !!d.playing;
        return;
      }
      if (e.origin !== TRACKER || d.src !== "onepace-tr") return;
      if (typeof d.fs === "boolean" && (d.type === "prefs" || d.type === "seek")) { fsPref = d.fs; prefsSeen = true; }
      if (d.type === "fs") fsMode = !!d.on;
      else if (d.type === "diag") send({ type: "diag-info", info: diag() });
    });

    function diag() {
      const yn = (x) => (x ? "ja" : "nein");
      const ov = overlay();
      return [`Drive v${VERSION}`, `Bedienebene:${yn(ov)}`, `sichtbar:${yn(overlayShown())}`, `VollbildKnopf:${yn(fsBtn())}`,
        `YT-Meldung:${yn(ytSeen)}`, `spielt:${yn(playing)}`, `Menue:${yn(menuOpen())}`, `letzteEingabe:${((Date.now() - lastInput) / 1000).toFixed(1)}s`,
        `Vollbild:${yn(isFs())}`, `TrackerVollbild:${yn(fsMode)}`, `AutoVollbild:${yn(fsPref)}${prefsSeen ? "" : "(?)"}`].join(" | ");
    }

    // beim Tracker melden (bis er antwortet)
    send({ type: "drive-hello" });
    const helloTimer = setInterval(() => { if (prefsSeen) clearInterval(helloTimer); else send({ type: "drive-hello" }); }, 2000);
  }
})();
