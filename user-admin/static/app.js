"use strict";

const HEADERS = { "Content-Type": "application/json", "X-Requested-With": "user-admin" };
const $ = (id) => document.getElementById(id);

let state = { users: [], tenants: [], groups: [] };
let editing = null; // Benutzername im Bearbeitungsmodus, sonst null

function say(text, kind) {
  const el = $("msg");
  el.textContent = text || "";
  el.className = kind || "";
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: HEADERS,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try { data = await res.json(); } catch (e) { /* leere Antwort */ }
  if (!res.ok) throw new Error(data.error || "Fehler " + res.status);
  return data;
}

async function load() {
  state = await api("GET", "/api/users");
  renderForm();
  renderRows();
}

function renderForm() {
  const tenant = $("f-tenant");
  const current = tenant.value;
  tenant.replaceChildren(...state.tenants.map((t) => new Option(t, t)));
  if (state.tenants.includes(current)) tenant.value = current;

  const box = $("f-groups");
  if (!box.childElementCount) {
    for (const g of state.groups) {
      const label = document.createElement("label");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = g;
      label.append(input, " " + g);
      box.append(label);
    }
  }
}

function selectedGroups() {
  const fromBoxes = [...document.querySelectorAll("#f-groups input:checked")].map((i) => i.value);
  const extra = $("f-extra").value.split(",").map((g) => g.trim()).filter(Boolean);
  return [...new Set([...fromBoxes, ...extra])];
}

function resetForm() {
  editing = null;
  $("form").reset();
  $("f-user").disabled = false;
  $("f-active").checked = true;
  $("form-title").textContent = "Benutzer anlegen";
  $("f-submit").textContent = "Anlegen";
  $("f-cancel").hidden = true;
}

function startEdit(u) {
  editing = u.user;
  $("f-user").value = u.user;
  $("f-user").disabled = true;
  $("f-tenant").value = u.tenant;
  for (const input of document.querySelectorAll("#f-groups input")) {
    input.checked = u.groups.includes(input.value);
  }
  $("f-extra").value = u.groups.filter((g) => !state.groups.includes(g)).join(", ");
  $("f-active").checked = u.active;
  $("form-title").textContent = "Benutzer bearbeiten";
  $("f-submit").textContent = "Speichern";
  $("f-cancel").hidden = false;
  say("");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function button(text, onClick, cls, disabled) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = text;
  if (cls) b.className = cls;
  if (disabled) { b.disabled = true; b.title = "Benutzer ist gesperrt"; }
  b.addEventListener("click", onClick);
  return b;
}

async function run(action, okText) {
  try {
    await action();
    await load();
    say(okText, "ok");
  } catch (err) {
    say(err.message, "err");
  }
}

function renderRows() {
  const body = $("rows");
  if (!state.users.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 5;
    td.className = "empty";
    td.textContent = "Noch keine Benutzer angelegt.";
    tr.append(td);
    body.replaceChildren(tr);
    return;
  }
  const rows = state.users.map((u) => {
    const tr = document.createElement("tr");
    if (!u.active) tr.className = "inactive";

    const name = document.createElement("td");
    name.textContent = u.user;

    const tenant = document.createElement("td");
    tenant.textContent = u.tenant;

    const groups = document.createElement("td");
    for (const g of u.groups) {
      const tag = document.createElement("span");
      tag.className = "tag";
      tag.textContent = g;
      groups.append(tag);
    }

    const status = document.createElement("td");
    status.className = u.active ? "state-on" : "state-off";
    status.textContent = u.active ? "aktiv" : "gesperrt";

    const actions = document.createElement("td");
    actions.className = "actions";
    actions.append(
      button("Token", () => showToken(u), "", !u.active),
      button("Bearbeiten", () => startEdit(u)),
      button(u.active ? "Sperren" : "Entsperren", () =>
        run(() => api("PUT", "/api/users/" + encodeURIComponent(u.user), { active: !u.active }),
          u.active ? "Gesperrt: " + u.user : "Entsperrt: " + u.user)),
      button("Löschen", () => {
        if (!confirm("Benutzer " + u.user + " wirklich löschen?")) return;
        run(() => api("DELETE", "/api/users/" + encodeURIComponent(u.user)), "Gelöscht: " + u.user);
      }, "danger"),
    );

    tr.append(name, tenant, groups, status, actions);
    return tr;
  });
  body.replaceChildren(...rows);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    const box = $("t-value");
    box.focus();
    box.select();
    return document.execCommand("copy"); // Fallback ohne Clipboard-API
  }
}

async function showToken(u) {
  try {
    const hours = Number($("t-hours").value);
    const data = await api("POST", "/api/users/" + encodeURIComponent(u.user) + "/token", { hours });
    $("t-user").textContent = data.user;
    $("t-value").value = data.token;
    $("t-info").textContent = "Mandant " + data.tenant + ", gültig bis " + new Date(data.expires_at * 1000).toLocaleString("de-DE");
    $("token-box").hidden = false;
    const copied = await copyText(data.token);
    say(copied ? "Token für " + data.user + " erzeugt und in die Zwischenablage kopiert." : "Token erzeugt. Bitte aus dem Feld kopieren.", copied ? "ok" : "");
  } catch (err) {
    say(err.message, "err");
  }
}

$("t-copy").addEventListener("click", async () => {
  say((await copyText($("t-value").value)) ? "Token kopiert." : "Kopieren nicht möglich, bitte Text markieren und Strg+C.", "ok");
});
$("t-close").addEventListener("click", () => { $("token-box").hidden = true; $("t-value").value = ""; });

$("form").addEventListener("submit", (event) => {
  event.preventDefault();
  const groups = selectedGroups();
  const active = $("f-active").checked;
  const tenant = $("f-tenant").value;
  if (editing) {
    const user = editing;
    run(async () => {
      await api("PUT", "/api/users/" + encodeURIComponent(user), { tenant, groups, active });
      resetForm();
    }, "Gespeichert: " + user);
  } else {
    const user = $("f-user").value.trim();
    run(async () => {
      await api("POST", "/api/users", { user, tenant, groups, active });
      resetForm();
    }, "Angelegt: " + user);
  }
});

$("f-cancel").addEventListener("click", () => { resetForm(); say(""); });

load().catch((err) => say(err.message, "err"));
