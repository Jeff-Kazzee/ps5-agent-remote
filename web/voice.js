// Direct control uses the same action IDs as the keyboard. No transcript is
// forwarded to an agent, stored in activity or interpreted as a server request.
voiceControls = (() => {
  const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
  const local = Speech && "processLocally" in Speech.prototype && typeof Speech.available === "function";
  const language = {langs:["en-US"], processLocally:true};
  const notice = text => $("voiceNotice").textContent = text;
  const normalize = text => text.toLowerCase().trim().replace(/[.!?]+$/, "").replace(/\s+/g, " ");
  const controls = new Map();
  for (const [id, label] of Object.entries(actionLabels)) {
    if (id === "RELEASE_ALL") continue;
    $("voiceAction").add(new Option(label, id));
    controls.set(normalize(label), id);
    if (Object.hasOwn(buttons,id)) controls.set(id.toLowerCase(), id);
  }
  $("voiceAction").value = "CROSS";
  for (const direction of ["up","down","left","right"]) {
    controls.set("d pad " + direction, direction.toUpperCase());
    controls.set("move " + direction, "LEFT_" + direction.toUpperCase());
    controls.set("look " + direction, "RIGHT_" + direction.toUpperCase());
  }
  for (const side of ["l","r"]) {
    for (const [index,word] of ["one","two","three"].entries()) {
      const id = side.toUpperCase() + (index + 1);
      controls.set(side + " " + word, id);
      controls.set(side + " " + (index + 1), id);
    }
  }
  for (const [name,id] of Object.entries({
    x:"CROSS", "p s":"PS", "touch pad":"TOUCHPAD", "move forward":"LEFT_UP",
    "move back":"LEFT_DOWN", "move backward":"LEFT_DOWN"
  })) controls.set(name, id);

  const storageKey = "ps5-remote-voice-v1";
  const aliases = new Map();
  function validPhrase(name, id, existing = aliases) {
    return typeof id === "string" && (Object.hasOwn(buttons,id) || stickActions.has(id)) &&
      /^[a-z0-9][a-z0-9 ]{0,31}$/.test(name) && !controls.has(name) && !existing.has(name) &&
      !/\b(stop|pause|resume|microphone|release|hold|press|tap|then|and|cancel)\b/.test(name);
  }
  function renderAliases() {
    $("voiceAliases").replaceChildren();
    for (const [name,id] of aliases) {
      const row = document.createElement("div"), remove = document.createElement("button");
      remove.textContent = "Remove";
      remove.setAttribute("aria-label", "Remove " + name);
      remove.onclick = () => {
        aliases.delete(name);
        saveAliases("Phrase removed.");
        $("voicePhrase").focus();
      };
      row.append("“" + name + "” → " + actionLabels[id], remove);
      $("voiceAliases").append(row);
    }
  }
  function saveAliases(message) {
    try { localStorage.setItem(storageKey, JSON.stringify([...aliases])); }
    catch { message = "Changed for this page only. Storage unavailable."; }
    $("phraseNotice").textContent = message;
    renderAliases();
  }
  try {
    const entries = JSON.parse(localStorage.getItem(storageKey) || "[]");
    if (!Array.isArray(entries)) throw Error();
    for (const pair of entries) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" ||
          !validPhrase(pair[0], pair[1])) throw Error();
      aliases.set(pair[0],pair[1]);
    }
  } catch {
    aliases.clear();
    $("phraseNotice").textContent = "Saved phrases unavailable. Standard commands still work.";
  }
  renderAliases();
  $("phraseForm").onsubmit = e => {
    e.preventDefault();
    const name = normalize($("voicePhrase").value), id = $("voiceAction").value;
    if (!validPhrase(name,id)) {
      $("phraseNotice").textContent = "Choose a unique phrase using letters, numbers and spaces. Keep command words free.";
      return;
    }
    aliases.set(name,id);
    saveAliases("Added “" + name + "” for " + actionLabels[id] + ".");
    $("voicePhrase").value = "";
  };

  function draftPhrases() {
    const draft = new Map();
    for (const [name,id] of aliases) {
      if (!draft.has(id)) draft.set(id, []);
      draft.get(id).push(name);
    }
    return draft;
  }
  function editPhrases(rows, draft) {
    rows.firstChild.textContent = "Add a phrase beside its action. Leave it blank to use the standard command. Stop and Resume controls stay available.";
    const preset = document.createElement("button");
    preset.className = "preset";
    preset.innerHTML = "<strong>Add common phrases</strong><span>Jump → Cross · Go back → Circle · Run → Left stick up</span>";
    preset.onclick = () => {
      for (const [id,name] of [["CROSS","jump"],["CIRCLE","go back"],["LEFT_UP","run"]]) {
        if (![...draft.values()].flat().some(v => normalize(v) === name))
          draft.set(id, [...(draft.get(id) || []).filter(Boolean),name]);
      }
      editBindings("voice");
      $("bindingNote").textContent = "Common phrases added. Save to apply.";
      rows.querySelector(".preset").focus();
    };
    rows.append(preset);
    for (const [id,label] of Object.entries(actionLabels)) {
      if (id === "RELEASE_ALL") continue;
      const names = draft.get(id) || [""];
      names.forEach((name,index) => {
        const row = document.createElement("label"), field = document.createElement("input");
        field.value = name;
        field.maxLength = 32;
        field.autocomplete = "off";
        field.placeholder = "Add phrase";
        field.setAttribute("aria-label", "Phrase for " + label + (index ? " " + (index + 1) : ""));
        field.dataset.actionId = id;
        field.dataset.index = index;
        field.classList.toggle("assigned", !!name);
        field.oninput = () => {
          names[index] = field.value;
          draft.set(id,names);
          field.classList.toggle("assigned", !!field.value.trim());
          field.removeAttribute("aria-invalid");
          $("bindingNote").textContent = "";
        };
        row.append(label,field);
        rows.append(row);
      });
    }
  }
  function commitPhrases(draft) {
    const next = new Map();
    for (const [id,names] of draft) {
      for (const [index,raw] of names.entries()) {
        const name = normalize(raw);
        if (!name) continue;
        if (!validPhrase(name,id,next)) {
          editBindings("voice");
          const field = $("bindingRows").querySelector('[data-action-id="' + id + '"][data-index="' + index + '"]');
          field.setAttribute("aria-invalid","true");
          field.focus();
          $("bindingNote").textContent = "Choose a unique phrase for " + actionLabels[id] + ". Avoid reserved commands.";
          return false;
        }
        next.set(name,id);
      }
    }
    if (next.size !== aliases.size || [...next].some(([name,id]) => aliases.get(name) !== id)) {
      aliases.clear();
      for (const [name,id] of next) aliases.set(name,id);
      saveAliases("Voice phrases updated.");
    }
    return true;
  }

  let session = null, pausing = false;
  const held = new Map();
  function show() {
    const releaseFocused = document.activeElement === $("releaseHolds");
    const state = !session ? "" : session.paused ? "Paused · Say “Resume controls”" :
      session.listening ? "Listening" : "Starting microphone…";
    const names = [...held.keys()].map(id => actionLabels[id]);
    $("voiceState").textContent = [state, names.length ? "Voice held · " + names.join(", ") : ""].filter(Boolean).join(" · ");
    $("voiceToggle").setAttribute("aria-pressed", String(!!session));
    $("voiceToggle").textContent = session ? "Turn microphone off" : "Start listening";
    if (releaseFocused && !$("holdMode").checked && !session && !held.size) {
      // Losing the focused Release button would turn a second Enter into Cross.
      $("voicePanel").querySelector("summary").focus({preventScroll:true});
    }
  }
  function release(id, send = true) {
    const item = held.get(id);
    if (!item) return false;
    clearTimeout(item.timer);
    held.delete(id);
    if (send) item.source(id, "release");
    show();
    return true;
  }
  function releaseStick(stick) {
    for (const id of held.keys()) if (stickActions.get(id)?.stick === stick) release(id);
  }
  function end(message, send = true) {
    if (!session && !held.size) return;
    const mic = session?.mic;
    session = null;
    clearTimeout(startTimer);
    for (const id of held.keys()) release(id, send);
    try { mic?.abort(); } catch { /* Recognition has already ended. */ }
    show();
    notice(message);
  }
  // A remote reset already neutralizes inputs. Do not echo old releases.
  function reset() {
    if (!pausing) end("Voice controls stopped. Microphone off.", false);
  }
  function ready() {
    return canSend() && connectionKnown && lastState?.connected && !!lastState.voice_session &&
      (!session || session.scope === lastState.voice_session) && !$("bindings").open &&
      !["waiting","active"].includes(assistView?.phase);
  }
  const stopCommands = new Set(["stop", "pause", "release all"]);
  function run(text) {
    const command = normalize(text);
    if (command === "microphone off") return end("Microphone off.");
    if (stopCommands.has(command)) {
      if (session) session.paused = true;
      for (const id of held.keys()) release(id, false);
      pausing = true;
      try { dispatchControl("RELEASE_ALL", "tap"); }
      finally { pausing = false; }
      show();
      return notice(session ? "All released. Listening only for “Resume controls” or “Microphone off”." : "All released.");
    }
    if (!ready()) return notice("Connect the remote and finish Assist before using voice controls.");
    if (session?.paused) {
      if (command !== "resume controls") return notice("Paused. Say “Resume controls” or “Microphone off”.");
      session.paused = false;
      show();
      return notice("Listening for commands.");
    }
    const [,verb,name] = /^(?:(press|tap|hold|release) )?(.+)$/.exec(command) || [];
    const id = controls.get(name) || aliases.get(name);
    if (!id) return notice("Command not recognized. Nothing sent.");
    const label = actionLabels[id], stick = stickActions.get(id)?.stick;
    if (verb === "release") return notice(release(id) ? "Released " + label + "." : "No voice hold on " + label + ".");
    const source = createControlSource(session?.scope ?? lastState.voice_session);
    if (!stick && verb !== "hold") {
      return notice(source(id,"tap") ? "Tapped " + label + "." : "No tap sent. Check active holds.");
    }
    if (["OPTIONS","SHARE","PS"].includes(id)) return notice("Only taps are available for this button.");
    if (stick && (verb === "tap" || verb === "press")) return notice("Say a direction such as “Move forward”.");
    if (held.has(id)) return notice("Already holding " + label + ".");
    if (stick) releaseStick(stick);
    if (!source(id,"press")) return notice("Cannot hold that control right now.");
    const timer = setTimeout(() => {
      if (release(id)) notice("Released " + label + " after five seconds.");
    }, 5000);
    held.set(id,{source,timer});
    show();
    notice("Holding " + label + " for up to five seconds.");
  }
  $("voiceForm").onsubmit = e => {
    e.preventDefault();
    const text = $("voiceText").value;
    $("voiceText").value = "";
    run(text);
  };

  let startTimer;
  const unavailable = "On-device speech unavailable. Type a command or use Windows + H.";
  function fail(current, message) {
    if (session === current) end(message);
  }
  function recognize(current) {
    const mic = current.mic = new Speech();
    mic.lang = language.langs[0];
    mic.processLocally = true;
    if (mic.processLocally !== true) return fail(current,unavailable);
    mic.continuous = true;
    mic.interimResults = false;
    mic.maxAlternatives = 1;
    mic.onstart = () => {
      if (session !== current) return;
      clearTimeout(startTimer);
      current.listening = true;
      show();
      notice("Listening on this device. Say “Stop” to pause.");
    };
    mic.onresult = event => {
      if (session !== current || !current.listening) return;
      // Final results form an immutable prefix. Advance past finals only, so
      // a trailing interim Stop still counts when it becomes final.
      const first = current.next;
      let stop = false, off = false;
      while (event.results[current.next]?.isFinal) {
        const result = event.results[current.next++];
        const text = result[0]?.transcript;
        if (typeof text !== "string") continue;
        const command = normalize(text);
        if (stopCommands.has(command)) stop = true;
        if (command === "microphone off") off = true;
      }
      if (first === current.next) return;
      // A stop takes priority over every accompanying action, even resume.
      if (stop) run("stop");
      if (off) return run("microphone off");
      if (stop) return;
      if (!ready()) return end("Remote unavailable. Microphone off.");
      const result = event.results[first];
      if (event.resultIndex !== first || event.results.length !== first + 1 ||
          result.length !== 1 || typeof result[0]?.transcript !== "string") {
        return notice("Say one command at a time. Nothing sent.");
      }
      run(result[0].transcript);
    };
    mic.onerror = e => fail(current, e.error === "not-allowed" ?
      "Microphone permission denied. Type a command or use Windows + H." : "Speech interrupted. Microphone off.");
    mic.onend = () => fail(current, "Listening ended. Choose Start listening to use voice again.");
    mic.start();
  }
  $("voiceToggle").onclick = async () => {
    if (session) return end("Microphone off.");
    if (!ready()) return notice("Connect the remote and finish Assist first.");
    if (!local) return notice(unavailable);
    const current = session = {next:0, paused:false, listening:false, scope:lastState.voice_session};
    show();
    notice("Checking local speech support…");
    startTimer = setTimeout(() => fail(current, "Speech startup timed out. Microphone off."), 15000);
    try {
      const status = await Speech.available(language);
      if (session !== current) return;
      if (!ready()) return end("Remote unavailable. Microphone off.");
      if (status !== "available") {
        const downloadable = status === "downloadable" && typeof Speech.install === "function";
        $("voiceInstall").hidden = !downloadable;
        return end(downloadable ? "Download the English speech pack to listen locally, or use the command box." :
          status === "downloading" ? "Speech pack downloading. Try again when it finishes." : unavailable);
      }
      $("voiceInstall").hidden = true;
      recognize(current);
    } catch { fail(current, unavailable); }
  };
  $("voiceInstall").onclick = async () => {
    $("voiceInstall").disabled = true;
    $("voiceToggle").disabled = true;
    notice("Downloading English speech support…");
    try {
      if (!await Speech.install(language)) throw Error();
      $("voiceInstall").hidden = true;
      notice("Speech pack ready. Choose Start listening when ready.");
    } catch { notice("Download failed. Try again or use the command box."); }
    finally { $("voiceInstall").disabled = $("voiceToggle").disabled = false; }
  };
  if (!local) {
    $("voiceToggle").hidden = true;
    notice(unavailable);
  }
  $("voicePanel").addEventListener("toggle", () => {
    if (!$("voicePanel").open) end("Voice controls closed. Microphone off.");
  });
  document.addEventListener("focusin", e => {
    if (session && e.target.matches("input:not([type=checkbox]), textarea, select, [contenteditable]")) {
      end("Microphone off while editing.");
    }
  });
  $("voicePanel").hidden = false;
  $("quickVoice").hidden = false;
  return {end, reset, releaseStick, draftPhrases, editPhrases, commitPhrases};
})();
