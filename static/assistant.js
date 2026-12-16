"use strict";

(() => {
  const connection = window.TaskConnection;
  const dialog = document.querySelector("#assistant-dialog");
  const input = document.querySelector("#assistant-command");
  const send = document.querySelector("#send-assistant");
  const log = document.querySelector("#chat-log");
  const clear = document.querySelector("#clear-chat");
  const usage = 'Posso consultar sua agenda, criar tarefas e atualizar o que você já fez. Experimente “O que tenho hoje?”, “Me lembre de pagar a internet amanhã às 9h” ou “Concluir pagar a internet”.';
  let pending = null;
  let selection = [];
  let busy = false;
  let generation = 0;

  const weekdays = ["domingo", "segunda", "terca", "quarta", "quinta", "sexta", "sabado"];
  const weekdayPattern = "domingo|(?:segunda|ter[çc]a|quarta|quinta|sexta)(?:-feira)?|s[áa]bado";
  const months = ["janeiro", "fevereiro", "março", "abril", "maio", "junho",
    "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
  const monthPattern = months.join("|").replace("ç", "[çc]");
  const writtenDate = `\\d{1,2} de (?:${monthPattern})(?: (?:de )?\\d{4})?`;
  const dayPattern = `hoje|amanh[ãa]|depois de amanh[ãa]|${weekdayPattern}|${writtenDate}|\\d{1,2}/\\d{1,2}(?:/\\d{4})?`;
  const prefix = "(?:(?:para |pra |no )?(?:o )?dia |para |pra |na |no )?";
  const scheduledDate = new RegExp(` ${prefix}(${dayPattern})(?: [àa]s? (.+))?$`, "i");
  const dateFirst = new RegExp(`^${prefix}(${dayPattern})(?: [àa]s? (\\S+))? (?:para|pra) (.+)$`, "i");

  function orderSchedule(title) {
    // Aceita acentos e espaços comuns na digitação sem alterar título ou notas.
    title = title.normalize("NFC")
      .replace(/ (?:[áàa]s|[áà]) *(\d{1,2}) *(?:horas?|h) *(?:(\d{2})(?: *min)?)?(?=[.!?]?$| +(?:para|pra) )/gi,
        (_, hour, minutes) => " às " + hour + "h" + (minutes || ""))
      .replace(/ (?:[áàa]s|[áà]) *(?=\d)/gi, " às ");
    const match = dateFirst.exec(title);
    if (!match) return title;
    const [, day, earlyTime, description] = match;
    const lateTime = / [àa]s? (\d\S*)$/i.exec(description);
    if (earlyTime && lateTime) throw new Error("Encontrei dois horários. Qual deles devo usar?");
    const time = earlyTime || lateTime?.[1];
    const text = lateTime ? description.slice(0, lateTime.index) : description;
    return text + " " + day + (time ? " às " + time : "");
  }

  const relativeDate = /\s+(?:para )?daqui a (\d{1,4})\s+(minutos?|horas?)[.!]?$/i;
  const normalize = (text) => text.toLocaleLowerCase("pt-BR").normalize("NFD").replace(/\p{M}/gu, "");

  function resolveDate(dateText, timeText, now) {
    const time = /^(\d{1,2})(?:h(\d{2})?|:(\d{2}))?[.!]?$/i.exec(timeText || "");
    if (!time || Number(time[1]) > 23 || Number(time[2] || time[3] || 0) > 59) {
      throw new Error('Informe um horário válido, como “amanhã às 9h30” ou “dia 25/11 às 14:00”.');
    }
    const hours = Number(time[1]);
    const minutes = Number(time[2] || time[3] || 0);
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
    let day = normalize(dateText).replace(/-feira$/, "");
    const written = /^(\d{1,2}) de ([a-z]+)(?: (?:de )?(\d{4}))?$/.exec(day);
    if (written) {
      const monthNumber = months.findIndex(name => normalize(name) === written[2]) + 1;
      day = [written[1], monthNumber, written[3] || now.getFullYear()].join("/");
    }
    const [dayOfMonth, month, year = now.getFullYear()] = day.split("/").map(Number);
    if (day.includes("/")) {
      date.setFullYear(year, month - 1, dayOfMonth);
      if (year < 1000 || date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== dayOfMonth) {
        throw new Error("Essa data não existe. Confira o dia, o mês e o ano.");
      }
    } else {
      const weekday = weekdays.indexOf(day);
      const offset = weekday >= 0 ? (weekday - now.getDay() + 7) % 7 || 7
        : day === "depois de amanha" ? 2 : day === "amanha" ? 1 : 0;
      date.setDate(date.getDate() + offset);
    }
    date.setHours(hours, minutes, 0, 0);
    if (date.getHours() !== hours || date.getMinutes() !== minutes) throw new Error("Esse horário não existe no fuso deste aparelho.");
    return date.toISOString();
  }

  function parse(command, now = new Date()) {
    const value = command.trim().replace(/\s+/g, " ");
    const normalized = normalize(value).replace(/[?.!]$/, "");
    const listing = /^(?:mostrar|listar|ver) (?:as |minhas )?tarefas(?: (?:de )?(hoje|amanha|pendentes|concluidas|todas))?$/.exec(normalized);
    if (listing) return { view: listing[1] || "todas" };

    const change = /^(concluir|conclua|reabrir|reabra|deixar pendente) (?:(?:a )?tarefa )?(.+)$/.exec(normalized);
    if (change) {
      const query = change[2].replace(/^["“]|["”]$/g, "").trim();
      if (!query) throw new Error("Informe o nome da tarefa.");
      return { query, completed: change[1].startsWith("concl") };
    }

    const noteRequest = /^(?:(?:mostrar|mostre|ver|ler|consultar) (?:a |as )?(?:anotacao|anotacoes|notas?) (?:da|do|de)|o que (?:eu )?preciso levar (?:para|pra)(?: a| o)?) (?:tarefa )?(.+)$/.exec(normalized);
    if (noteRequest) {
      const query = noteRequest[1].replace(/^["“]|["”]$/g, "").trim();
      if (query) return { noteQuery: query };
    }

    const creation = /^(?:adicionar|adicione|adiciona|criar|crie|cria|agendar|agende|anotar|anote)(?:\s*:\s*|\s+)(.*)$/i.exec(value);
    if (!creation) throw new Error(usage);
    const content = creation[1].replace(/^(?:uma?\s+)?tarefa(?:\s*:\s*|\s+|$)/i, "");
    const notesMarker = /;\s*(?:nota(?:s)?|anota(?:ç[ãa]o|ç[õo]es|cao|coes))\s*:\s*/i.exec(content);
    const title = orderSchedule((notesMarker ? content.slice(0, notesMarker.index) : content).trim());
    const notes = notesMarker ? content.slice(notesMarker.index + notesMarker[0].length).trim() : "";
    if (notesMarker && !notes) throw new Error('Escreva a anotação depois de “; nota:”.');

    const relative = relativeDate.exec(title);
    const schedule = relative ? null : scheduledDate.exec(title);
    let due_at = null;
    let text = title;
    if (relative) {
      const amount = Number(relative[1]);
      if (!amount) throw new Error("Informe pelo menos um minuto ou uma hora.");
      const minutes = normalize(relative[2]).startsWith("hora") ? amount * 60 : amount;
      due_at = new Date(now.getTime() + minutes * 60_000).toISOString();
      text = title.slice(0, relative.index).trim();
    } else if (schedule) {
      if (!schedule[2] && title.slice(0, schedule.index).trim()) {
        return { missingTime: true, value, day: schedule[1] };
      }
      due_at = resolveDate(schedule[1], schedule[2], now);
      text = title.slice(0, schedule.index).trim();
    } else if (/\bdaqui a\b|\s+[àa]s?\s+\d/i.test(title)) {
      throw new Error('Use um dia e um horário, como “sexta às 14h”, ou um prazo como “daqui a 15 minutos”.');
    }
    if (!text || text.length > 500) throw new Error("Use um nome de tarefa com até 500 caracteres.");
    return { task: { text, due_at, notes } };
  }

  const formatDate = value => new Date(value).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
  const describe = task => task.text + (task.due_at ? " · " + formatDate(task.due_at) : " · sem data");

  function say(text, mine = false) {
    const bubble = document.createElement("p");
    bubble.textContent = text;
    if (mine) bubble.className = "mine";
    bubble.setAttribute("aria-label", (mine ? "Você. " : "Assistente. ") + text);
    log.append(bubble);
    while (log.children.length > 60) log.firstElementChild.remove();
    log.scrollTop = log.scrollHeight;
  }

  function options(labels) {
    const group = document.createElement("div");
    group.className = "chat-options";
    for (const label of labels) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      if (label.startsWith("Confirmar")) button.className = "primary-button";
      button.onclick = () => submit(label);
      group.append(button);
    }
    log.append(group);
    log.scrollTop = log.scrollHeight;
  }

  function reset() {
    generation++;
    selection = [];
    pending = null;
    input.value = "";
    log.replaceChildren();
    say("Oi! Quer organizar seu dia? Posso mostrar seus próximos compromissos ou anotar uma tarefa.");
  }

  function propose(task, completed) {
    const creating = completed === undefined;
    if (!creating && task.completed === completed) {
      say("“" + task.text + "” já está " + (completed ? "concluída." : "pendente."));
      return;
    }
    pending = { task, completed };
    const verb = creating ? "Criar" : completed ? "Concluir" : "Reabrir";
    say(verb + " “" + describe(task) + "”?" + (creating && task.notes ? "\n" + task.notes : ""));
    options(["Confirmar " + (creating ? "criação" : completed ? "conclusão" : "reabertura"), "Cancelar"]);
  }

  function showList(tasks, view) {
    const now = new Date();
    const day = new Date(now);
    if (view === "amanha") day.setDate(day.getDate() + 1);
    const matches = tasks.filter(task => {
      switch (view) {
        case "hoje":
        case "amanha": return task.due_at && new Date(task.due_at).toDateString() === day.toDateString();
        case "pendentes": return !task.completed;
        case "concluidas": return task.completed;
        case "atrasadas": return !task.completed && task.due_at && new Date(task.due_at) < now;
        case "proxima": return !task.completed && task.due_at && new Date(task.due_at) >= now;
        default: return true;
      }
    });
    const time = task => task.due_at ? Date.parse(task.due_at) : Infinity;
    matches.sort((a, b) => Number(a.completed) - Number(b.completed) || time(a) - time(b));
    selection = matches.slice(0, view === "proxima" ? 1 : 10);
    const heading = { hoje: "Hoje", amanha: "Amanhã", pendentes: "Pendentes", concluidas: "Concluídas",
      atrasadas: "Em atraso", proxima: "Próximo compromisso", todas: "Sua lista" }[view];
    if (!selection.length) {
      say(view === "proxima" ? "Você não tem compromissos futuros com horário marcado." : heading + " · nenhuma tarefa encontrada.");
      return;
    }
    const remaining = matches.filter(task => !task.completed).length;
    let summary = "";
    if (view !== "proxima") {
      const total = matches.length;
      const count = total === 1 ? "1 tarefa" : total + " tarefas";
      summary = " · " + count;
      if (remaining === 0) summary += total === 1 ? " concluída" : " concluídas";
      else if (remaining < total) summary += ", " + remaining + " por fazer";
    }
    const lines = selection.map((task, i) => (i + 1) + ". " + describe(task) + (task.completed ? " ✓ concluída" : ""));
    if (matches.length > 10 && view !== "proxima") lines.push("Mostrei as 10 primeiras. Veja as demais na lista.");
    say([heading + summary, ...lines].join("\n"));
    options(["Ver notas", selection[0].completed ? "Reabrir" : "Concluir"]);
  }

  function selectTask(tasks, command) {
    const query = command.query || command.noteQuery;
    let matches;
    const ordinal = ["primeira", "segunda", "terceira", "quarta", "quinta", "sexta", "setima", "oitava", "nona", "decima"];
    const reference = query.replace(/^a /, "");
    const index = /^\d+$/.test(reference) ? Number(reference) - 1 : ordinal.indexOf(reference);
    if (!selection.length && /^(ela|essa|esta|essas)$/.test(reference)) {
      return say("Qual é a tarefa? Escreva o pedido com o nome, como “Concluir pagar a internet”, ou consulte sua lista primeiro.");
    }
    if (selection.length && (index >= 0 || /^(ela|essa|esta|essas)$/.test(reference))) {
      const ids = index >= 0 ? [selection[index]?.id] : selection.map(item => item.id);
      matches = ids.map(id => tasks.find(task => task.id === id)).filter(Boolean);
    } else {
      matches = tasks.filter(task => normalize(task.text).includes(query));
    }
    selection = matches.slice(0, 10);
    if (!matches.length) return say("Não encontrei essa tarefa na lista ativa. Confira o título ou peça “Mostrar tarefas”.");
    if (matches.length > 1) {
      pending = { choosing: command };
      say("Qual delas? Responda com o número.\n" + selection.map((task, i) => (i + 1) + ". " + describe(task) + (task.completed ? " ✓" : "")).join("\n"));
      options(selection.map((_, i) => String(i + 1)));
      return;
    }
    const task = matches[0];
    if (command.query) propose(task, command.completed);
    else say("“" + task.text + "”\n" + (task.notes?.trim() || "Esta tarefa ainda não tem anotações."));
  }

  async function reply(value, version) {
    value = value.replace(/^(?:por favor,? |pode |vo[cç][êe] pode )/i, "").replace(/[, ]+por favor[?.!]?$/i, "");
    const previous = pending;
    pending = null;
    const key = normalize(value).replace(/[.!?]+$/, "").trim();
    if (/^(cancelar|cancela|nao|deixa pra la)$/.test(key)) return say(previous ? "Tudo bem, cancelei o pedido." : "Nenhuma alteração pendente.");
    if (/^(oi|ola|bom dia|boa tarde|boa noite|ajuda|o que voce faz|como funciona)$/.test(key)) return say(usage);
    if (/^(obrigado|obrigada|valeu)$/.test(key)) return say("Por nada! Quando precisar, é só chamar.");
    await connection.ready;
    if (version !== generation) return;
    const { mode, context } = connection.state;
    if (mode === "signed-out") return say("Entre na sua conta para consultar ou alterar tarefas.");
    const request = (path, settings = {}) => window.listActions.run(() => connection.request(path, { ...settings, expectedContext: context }));
    if (previous?.task && /^(sim|pode|pode confirmar|confirmar?( criacao| conclusao| reabertura)?)$/.test(key)) {
      const { task, completed } = previous;
      const creating = completed === undefined;
      const result = await request(creating ? "/api/tasks" : "/api/tasks/" + encodeURIComponent(task.id), {
        method: creating ? "POST" : "PATCH", body: JSON.stringify(creating ? task : { completed }),
      });
      if (generation !== version) return;
      selection = [result.task];
      say((creating ? "Criei" : completed ? "Concluí" : "Reabri") + " “" + describe(result.task) + "”.");
      window.listActions.applySavedTask(result.task);
      return;
    }
    if (previous?.missingTime && /^(?:as? )?\d/.test(key)) {
      value = previous.value.replace(/(?=;|$)/, " às " + key.replace(/^as? /, ""));
    }
    let command;
    if (/^(?:o que (?:eu )?tenho |(?:mostrar |listar |ver )?(?:minhas )?tarefas (?:de )?)?(?:para )?hoje e (?:para )?amanha$/.test(key)) {
      const { tasks } = await request("/api/tasks");
      if (version !== generation) return;
      showList(tasks, "hoje");
      log.querySelector(".chat-options")?.remove();
      showList(tasks, "amanha");
      return;
    }
    if (previous?.choosing && /^\d+$/.test(key)) {
      const field = previous.choosing.query ? "query" : "noteQuery";
      command = { ...previous.choosing, [field]: key };
    } else if (/^(ver notas|e as notas|quais as anotacoes|e as anotacoes)$/.test(key)) {
      command = { noteQuery: "essa" };
    } else if (/^(concluir|reabrir)$/.test(key)) {
      command = { query: "essa", completed: key === "concluir" };
    } else if (/^(qual (e )?(o |meu |a |minha )?proxim[oa]( compromisso| tarefa)?|proxim[oa]( compromisso| tarefa)?)$/.test(key)) {
      command = { view: "proxima" };
    } else {
      const view = /^(?:(?:e|o que (?:eu )?tenho|o que tem|quais sao|quais|mostre|mostrar|ver|listar) )?(?:para |pra )?(?:as )?(?:minhas )?(?:tarefas |compromissos )?(?:de |para |pra )?(hoje|amanha|pendentes|concluidas|atrasadas|todas)$/.exec(key);
      command = view ? { view: view[1] } : parse(value.replace(/^(?:me lembre de|me lembra de|lembre-me de|preciso) /i, "Adicionar "));
    }
    if (command.missingTime) {
      pending = command;
      return say("Para que horário " + command.day + "? Pode responder só com “9h” ou “14:30”.");
    }
    if (command.task) return propose(command.task);
    const { tasks } = await request("/api/tasks");
    if (version !== generation) return;
    if (command.view) showList(tasks, command.view);
    else selectTask(tasks, command);
  }

  async function submit(text) {
    const value = text.trim();
    if (!value || busy) return;
    const version = generation;
    busy = true;
    send.disabled = clear.disabled = true;
    input.value = "";
    log.querySelector(".chat-options")?.remove();
    say(value, true);
    try {
      await reply(value, version);
    } catch (error) {
      if (version === generation) say(error.message);
    } finally {
      busy = false;
      send.disabled = clear.disabled = false;
    }
  }

  function fitChat() {
    if (!dialog.open) return;
    const viewport = window.visualViewport;
    const height = viewport?.height || window.innerHeight;
    dialog.style.setProperty("--chat-height", height + "px");
    dialog.classList.toggle("compact", height < 480);
    dialog.style.setProperty("--chat-top", ((viewport?.offsetTop || 0) + (height - dialog.offsetHeight) / 2) + "px");
    log.scrollTop = log.scrollHeight;
  }

  window.visualViewport?.addEventListener("resize", fitChat);
  window.visualViewport?.addEventListener("scroll", fitChat);
  document.querySelector("#assistant-button").onclick = () => { dialog.showModal(); fitChat(); };
  document.querySelector("#close-assistant").onclick = () => dialog.close();
  clear.onclick = reset;
  document.querySelectorAll(".chat-shortcuts button").forEach(button => {
    button.onclick = () => submit(button.textContent);
  });
  document.querySelector("#assistant-form").onsubmit = event => {
    event.preventDefault();
    submit(input.value);
  };
  window.addEventListener("task-account-changed", () => { reset(); dialog.close(); });
  reset();
})();
