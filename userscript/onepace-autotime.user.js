// ==UserScript==
// @name         One Pace Tracker – Auto-Zeit
// @namespace    https://mowdow.github.io/onepace-tracker/
// @version      1.9.0
// @description  Meldet die Abspielposition des eingebetteten Drive-Players an den One Pace Tracker und springt beim Laden an die gespeicherte Stelle.
// @match        https://youtube.googleapis.com/embed/*
// @match        https://www.youtube.com/embed/*
// @grant        none
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/MowDow/onepace-tracker/main/userscript/onepace-autotime.user.js
// @downloadURL  https://raw.githubusercontent.com/MowDow/onepace-tracker/main/userscript/onepace-autotime.user.js
// ==/UserScript==

(function () {
  "use strict";
  const TRACKER = "https://mowdow.github.io";   // Nachrichten gehen nur an diese Seite
  const VERSION = "1.9.0";
  if (window.top === window) return;              // nur eingebettet (im Tracker) aktiv

  let video = null;
  let armed = false;       // erst melden, wenn der Tracker geantwortet hat (sonst würde 0:00 den Stand überschreiben)
  let pendingSeek = null;
  let lastSent = 0;

  const send = (msg) => {
    try { window.top.postMessage(Object.assign({ src: "onepace-us", v: 1, ver: VERSION, api: !!ytp() }, msg), TRACKER); } catch (e) {}
  };

  window.addEventListener("message", (e) => {
    if (e.origin !== TRACKER) return;
    const d = e.data;
    if (!d || d.src !== "onepace-tr") return;
    if (typeof d.fs === "boolean") fsPref = d.fs;
    if (d.type === "seek") {
      armed = true;
      if (d.t > 2) { pendingSeek = d.t; trySeek(false); }
    } else if (d.type === "play") {
      tryPlay();
    } else if (d.type === "fs") {
      setFsMode(!!d.on);
    } else if (d.type === "diag") {
      send({ type: "diag-info", info: diag() });
    } else if (d.type === "resume" && d.t >= 0) {
      armed = true;
      resumeAt(d.t);
    }
  });

  // YouTube-Player im Drive-Player: hat eigene Steuerung (seekTo/playVideo), die auch vor dem ersten Play greift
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

  // ---------- Vollbild beim ersten Play ----------
  // Drive bettet diesen Player ohne Vollbild-Erlaubnis ein → wir melden den Play-Klick an den Tracker,
  // der dann den ganzen Player-Bereich in Vollbild schaltet (dort klappt auch das Querformat auf Android).
  let fsPref = false, hasPlayed = false, fsSent = false;
  // 1. Weg: den Vollbild-Button des Players selbst drücken → Drive macht ein echtes Vollbild
  //    (Player-Icon stimmt, Leiste blendet sich wie gewohnt aus). Muss im selben Tipp/Klick passieren.
  // 2. Weg (Ersatz): der Tracker schaltet den Player-Bereich in Vollbild.
  function requestFs() {
    if (!fsPref || fsSent) return;
    fsSent = true;
    const mp = document.getElementById("movie_player");
    const already = mp && mp.classList.contains("ytp-fullscreen");
    const btn = document.querySelector(".ytp-fullscreen-button");
    if (!already && btn) {
      try { btn.click(); } catch (e) {}
      setTimeout(() => send({ type: "fs-request" }), 900);   // Tracker prüft, ob schon Vollbild ist
    } else if (!already) {
      send({ type: "fs-request" });
    }
  }
  const onUserStart = (ev) => {
    if (!fsPref || hasPlayed || fsSent) return;
    if (ev.type === "keydown" && ![" ", "k", "Enter"].includes(ev.key)) return;
    if (video && !video.paused) return;          // Klick zum Pausieren → nichts tun
    requestFs();
  };
  window.addEventListener("pointerup", onUserStart, true);
  window.addEventListener("click", onUserStart, true);
  window.addEventListener("keydown", onUserStart, true);

  // ---------- Leiste automatisch ausblenden (alle Geräte, vor allem iPad) ----------
  // Einfache Regel, unabhängig von Timern des Players:
  //   Video läuft  +  seit der letzten Eingabe 2 s (Leiste/Start) bzw. 3 s (sonst) vergangen  →  Leiste weg.
  // Ein Wächter prüft das 4× pro Sekunde und setzt das Ausblenden immer wieder durch,
  // falls der Player seine eigenen Stile zurücksetzt.
  // Erster Tipp bei ausgeblendeter Leiste zeigt sie nur an (löst kein Pause/Play aus).
  const BAR_QS = ".ytp-chrome-bottom, .ytp-chrome-top, .ytp-gradient-bottom, .ytp-gradient-top";
  let fsMode = false, barHidden = false, swallowUntil = 0, lastInput = 0, inputDelay = 2000, wasPlaying = false;
  const mpEl = () => document.getElementById("movie_player");
  function isPlaying() {
    if ([...document.querySelectorAll("video")].some((v) => !v.paused && !v.ended)) return true;
    const mp = mpEl();
    if (mp && mp.classList.contains("playing-mode")) return true;
    const p = ytp();
    try { if (p && typeof p.getPlayerState === "function" && p.getPlayerState() === 1) return true; } catch (e) {}
    return false;
  }
  // Offenes Einstellungs-/Geschwindigkeitsmenü → Leiste nicht wegblenden
  const popupOpen = () => [...document.querySelectorAll(".ytp-popup")].some((p) => {
    if (!p.offsetHeight) return false;
    const cs = getComputedStyle(p);
    return cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity || "1") > 0.05;
  });
  function setBar(hidden) {
    barHidden = hidden;
    if (hidden) document.documentElement.setAttribute("data-op-hide", "1"); else document.documentElement.removeAttribute("data-op-hide");
    const mp = mpEl();
    if (mp) {
      mp.classList.toggle("ytp-autohide", hidden);          // eigene Ausblend-Klasse des Players
      if (hidden) mp.style.setProperty("cursor", "none", "important"); else mp.style.removeProperty("cursor");
    }
    document.querySelectorAll(BAR_QS).forEach((el) => {
      if (hidden) {
        el.style.setProperty("opacity", "0", "important");
        el.style.setProperty("visibility", "hidden", "important");
        el.style.setProperty("pointer-events", "none", "important");
      } else {
        el.style.removeProperty("opacity"); el.style.removeProperty("visibility"); el.style.removeProperty("pointer-events");
      }
    });
  }
  // Zusätzliche Ebene: Stylesheet-Regel an <html> (den Knoten fasst der Player nicht an)
  const HIDE_CSS = BAR_QS.split(",").map((q) => "html[data-op-hide] " + q.trim()).join(",") +
    "{opacity:0!important;visibility:hidden!important;pointer-events:none!important;transition:none!important}";
  try { const sh = new CSSStyleSheet(); sh.replaceSync(HIDE_CSS); document.adoptedStyleSheets = [...document.adoptedStyleSheets, sh]; }
  catch (e) { try { const st = document.createElement("style"); st.textContent = HIDE_CSS; (document.head || document.documentElement).appendChild(st); } catch (e2) {} }
  // Setzt der Player Stile/Klassen zurück, sofort wieder ausblenden (kein Aufblitzen)
  const reHide = () => {
    if (!barHidden) return;
    const needs = [...document.querySelectorAll(BAR_QS)].some((el) => el.style.getPropertyValue("visibility") !== "hidden") ||
      !document.documentElement.hasAttribute("data-op-hide");
    if (needs) setBar(true);
  };
  new MutationObserver(reHide).observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class", "data-op-hide"], subtree: true });
  function noteInput(onBar) { lastInput = Date.now(); inputDelay = onBar ? 2000 : 3000; }
  setInterval(() => {
    const playing = isPlaying();
    if (playing && !wasPlaying) noteInput(true);            // Start (egal wie) → nach 2 s weg
    wasPlaying = playing;
    if (!playing || popupOpen()) { if (barHidden) setBar(false); return; }
    if (Date.now() - lastInput >= inputDelay) { if (!barHidden) setBar(true); else reHide(); }
  }, 200);

  const inBar = (t) => !!(t && t.closest && t.closest(BAR_QS));
  const onActivity = (ev) => {
    if (Date.now() < swallowUntil) { ev.preventDefault(); ev.stopImmediatePropagation(); return; }
    const tap = ev.type === "touchstart" || ev.type === "pointerdown" || ev.type === "mousedown";
    if (barHidden && tap) {
      swallowUntil = Date.now() + 1500;                      // dieser Tipp blendet nur die Leiste ein (bis Finger hoch)
      ev.preventDefault(); ev.stopImmediatePropagation();
      setBar(false); noteInput(false);
      return;
    }
    if (ev.type === "mousemove" && ev.movementX === 0 && ev.movementY === 0) return;  // Schein-Bewegung nach Tipp
    if (barHidden && ev.type === "mousemove") setBar(false);
    noteInput(inBar(ev.target));
  };
  const onEnd = (ev) => {
    if (Date.now() < swallowUntil) {
      ev.preventDefault(); ev.stopImmediatePropagation();
      if (ev.type === "touchend" || ev.type === "pointerup" || ev.type === "mouseup") swallowUntil = Math.min(swallowUntil, Date.now() + 250);
      if (ev.type === "click") swallowUntil = 0;           // Ende dieses Tipps
      return;
    }
    if (inBar(ev.target)) noteInput(true);                   // Eingabe in der Leiste → nach 2 s weg
    // Im Ersatz-Vollbild des Trackers: Vollbild-Symbol beendet dieses Vollbild
    if (fsMode && ev.type === "click" && ev.target && ev.target.closest && ev.target.closest(".ytp-fullscreen-button")) {
      ev.preventDefault(); ev.stopImmediatePropagation();
      send({ type: "fs-exit" });
    }
  };
  ["touchstart", "pointerdown", "mousedown", "mousemove", "keydown"].forEach((t) => window.addEventListener(t, onActivity, { capture: true, passive: false }));
  ["touchend", "pointerup", "mouseup", "click", "keyup"].forEach((t) => window.addEventListener(t, onEnd, { capture: true, passive: false }));
  function setFsMode(on) { fsMode = on; }
  function diag() {
    const mp = mpEl(), bar = document.querySelector(".ytp-chrome-bottom");
    const yn = (x) => (x ? "ja" : "nein");
    return [`v${VERSION}`, `Player:${yn(mp)}`, `Leisten:${document.querySelectorAll(BAR_QS).length}`, `Videos:${document.querySelectorAll("video").length}`,
      `spielt:${yn(isPlaying())}`, `versteckt:${yn(barHidden)}`, `Menue:${yn(popupOpen())}`, `Deckkraft:${bar ? getComputedStyle(bar).opacity : "-"}`,
      `TrackerVollbild:${yn(fsMode)}`, `Klassen:${mp ? mp.className.replace(/\s+/g, " ").slice(0, 120) : "-"}`].join(" | ");
  }

  // Nächste Folge automatisch starten: mehrere Wege, weil der Player je nach Version anders reagiert.
  // Kann vom Browser blockiert werden (Autoplay-Regeln) – dann passiert einfach nichts.
  let playTimer = null;
  function tryPlay() {
    clearInterval(playTimer);
    let tries = 0;
    playTimer = setInterval(() => {
      tries++;
      if ((video && !video.paused) || tries > 30) { clearInterval(playTimer); return; }
      try {
        const mp = document.getElementById("movie_player");
        if (mp && typeof mp.playVideo === "function") mp.playVideo();
        else if (video) video.play().catch(() => {});
        else { const b = document.querySelector(".ytp-large-play-button, .ytp-play-button"); if (b) b.click(); }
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
    v.addEventListener("play", () => {
      // Falls der Start nicht über unseren Klick-Haken lief (z. B. Tippen auf dem Handy): nur mit frischer Nutzeraktion
      const ua = navigator.userActivation;
      if (!hasPlayed && ua && ua.isActive) requestFs();
      hasPlayed = true;
    });
    v.addEventListener("pause", () => { if (!v.ended) report(true); });
    v.addEventListener("seeked", () => { if (v.paused) report(true); });
    v.addEventListener("timeupdate", () => { if (!v.paused && Date.now() - lastSent > 10000) report(false); });
    v.addEventListener("ended", () => send({ type: "ended", d: v.duration }));
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") report(true); });
    window.addEventListener("pagehide", () => report(true));
    send({ type: "ready" });
    setTimeout(() => { armed = true; }, 5000);
  }

  send({ type: "hello" });   // sofort melden, auch bevor das Video-Element existiert

  const find = () => {
    const v = document.querySelector("video");
    if (v && v !== video) attach(v);
  };
  find();
  new MutationObserver(find).observe(document.documentElement, { childList: true, subtree: true });
})();
