import "server-only";
import { cacheLife, cacheTag } from "next/cache";
import { bookAgainPath } from "@/lib/booking-link";
import { guestThemeCss } from "@/lib/guest-theme";
import { html, trusted } from "@/lib/html";
import { getMenu, type Menu } from "@/lib/menu";
import { menuTag } from "@/lib/menu-cache";
import { photoUrls } from "@/lib/photo-urls";
import {
  type PromotionSlot,
  priceDisplay,
  pricesNow,
  promotionDisplay,
  shownPrices,
} from "@/lib/pricing";
import { type PublicTokenKind, resolvePublicToken } from "@/lib/tenant/public";

/**
 * The customer's menu page (spec 02), shared by every public URL that shows it.
 * Written as a string because an App Router page can't leave out the framework's
 * scripts, which alone break the budget (S-32). The whole of it is below: no web
 * fonts, one inline stylesheet, so one request draws the page. The generic menu
 * has no JavaScript at all. A table's page adds ordering (spec 06): Add buttons,
 * an order form and one small inline script, which talks to the uncached
 * endpoints under /api/t/ (S-32, proposed). Nothing about a session is ever
 * written into the page, which is cached and the same for everyone at the table.
 */

/** Cache Components needs one sample per route at build, which has no database. */
export const BUILD_SAMPLE_TOKEN = "build-sample";

/** Issue 24: a special starts or ends within this long of its window. */
const FRESH_FOR_SECONDS = 5 * 60;

/**
 * The page's own layout, on top of the guest theme (S-41): a header with the
 * restaurant's name, sticky category chips, and card-less rows split by
 * hairlines, with the photo on the left and the price on the right.
 */
const styles = `
[hidden]{display:none!important}
html{scroll-behavior:smooth}
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}}
main{max-width:40rem;margin:0 auto;padding-bottom:40px}
.head{padding:24px 16px 16px}
.hrow{display:flex;justify-content:space-between;align-items:flex-start;gap:12px}
h1{margin:0;font-size:24px;font-weight:600;line-height:1.25;letter-spacing:-.01em;text-wrap:balance}
.head p{margin:4px 0 0;font-size:15px;color:var(--ink-2)}
.head .table{font-weight:600;color:var(--ink);overflow-wrap:anywhere}
.wifi{display:flex;align-items:flex-start;gap:6px}
.wifi .icon{width:16px;height:16px}
.head .book-again{margin-top:8px}
.book-again a{color:var(--ink);font-weight:600;text-underline-offset:3px}
nav{position:sticky;top:0;z-index:2;display:flex;align-items:flex-start;gap:8px;padding:8px 16px;overflow-x:auto;background:var(--bg);border-bottom:1px solid var(--line);scrollbar-width:none}
@media not all and (min-width:640px){nav::-webkit-scrollbar{display:none}}
nav a{display:inline-flex;align-items:center;justify-content:center;flex:none;max-width:100%;min-height:44px;padding:0 16px;text-align:center;border:1px solid var(--line);border-radius:999px;background:var(--surface);font-size:15px;font-weight:500;text-decoration:none}
nav a:active{background:var(--surface-2)}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.sections section{padding:0 16px;scroll-margin-top:61px}
@media (min-width:640px){nav{flex-wrap:wrap;max-height:113px;overflow-y:auto;scrollbar-width:thin}.sections section{scroll-margin-top:125px}}
.sections h2{margin:28px 0 4px;font-size:20px;font-weight:600;line-height:1.3}
.sections>p{padding:0 16px;color:var(--ink-2)}
ul{margin:0;padding:0;list-style:none}
.sections li{display:flex;gap:12px;padding:16px 0}
.sections li+li{border-top:1px solid var(--line)}
.thumb{flex:none;width:64px;height:64px;border-radius:10px;object-fit:cover;background:var(--surface-2)}
.body{flex:1;min-width:0;display:flex;justify-content:space-between;gap:12px}
.left{display:flex;flex-direction:column;align-items:flex-start;min-width:0}
.right{display:flex;flex-direction:column;align-items:flex-end;gap:8px;flex:none}
.name{font-weight:600;line-height:1.35}
.price{font-weight:600;line-height:1.35;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.price s{display:block}
.sub{display:block;font-size:13px;font-weight:400;color:var(--ink-2)}
.desc{margin:2px 0 0;font-size:15px;line-height:1.45;color:var(--ink-2)}
.tag{display:inline-block;max-width:100%;margin-top:2px;padding:1px 8px;border-radius:12px;background:var(--surface-2);color:var(--ink-2);font-size:13px;font-style:normal;font-weight:600;line-height:20px;vertical-align:1px}
.sold-out .name,.sold-out .price{color:var(--ink-2)}
.sold-out .thumb{opacity:.5}
s{font-weight:400;color:var(--ink-2)}
`;

const stylesheet = trusted(guestThemeCss + styles);

type Markup = ReturnType<typeof html>;

const page = (title: string, body: Markup, after: Markup | null = null) =>
  html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${title}</title>
<style>${stylesheet}</style>
</head>
<body><main>${body}</main>${after}</body>
</html>
`;

/** An inline Lucide icon (S-41): its own paths, drawn by the theme's .icon. */
const icon = (paths: string, className = "icon") =>
  `<svg class="${className}" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;

const WIFI = trusted(
  icon(
    '<path d="M12 20h.01"/><path d="M2 8.82a15 15 0 0 1 20 0"/><path d="M5 12.859a10 10 0 0 1 14 0"/><path d="M8.5 16.429a5 5 0 0 1 7 0"/>',
  ),
);
const BELL =
  '<path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/>';

// --- ordering, on a table's page only (spec 06) ------------------------------

/** A Lucide icon drawn by CSS, for the elements the script makes. */
const mask = (paths: string) =>
  `url("data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'>${paths}</svg>`,
  )}")`;

const orderStyles = trusted(`:root{--i-check:${mask("<path d='M20 6 9 17l-5-5'/>")};--i-ok:${mask("<circle cx='12' cy='12' r='10'/><path d='m9 12 2 2 4-4'/>")};--i-trash:${mask("<path d='M3 6h18'/><path d='M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6'/><path d='M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2'/><path d='M10 11v6'/><path d='M14 11v6'/>")}}
main{padding-bottom:104px}
.ico::before{content:"";flex:none;width:16px;height:16px;background:currentColor;-webkit-mask:var(--i) center/contain no-repeat;mask:var(--i) center/contain no-repeat}
.waiter{display:inline-flex;align-items:center;gap:8px;flex:none;min-height:44px;padding:0 14px;border:1px solid var(--line);border-radius:10px;background:var(--surface);color:var(--ink);font-size:15px;font-weight:600;cursor:pointer;transition:background-color .18s ease-out,border-color .18s ease-out,color .18s ease-out;touch-action:manipulation}
.waiter:active{transform:translateY(1px)}
.waiter .ring,.waiter .w1,.waiter[data-called] .bell,.waiter[data-called] .w0{display:none}
.waiter[data-called] .ring{display:block}.waiter[data-called] .w1{display:inline}
.waiter[data-called]{background:var(--attention-soft);border-color:var(--attention);color:var(--attention-ink)}
@media (prefers-reduced-motion:no-preference){.waiter[data-called] .ring{animation:ring 2.4s ease-out 3}}
@keyframes ring{0%,60%,100%{transform:rotate(0)}10%{transform:rotate(-14deg)}20%{transform:rotate(12deg)}30%{transform:rotate(-8deg)}40%{transform:rotate(4deg)}}
.said{margin:-4px 16px 16px;padding:10px 12px;border-radius:10px;background:var(--attention-soft);color:var(--attention-ink);font-size:15px;font-weight:600}
.said:empty{margin:0;padding:0;height:0;overflow:hidden}
.confirm:empty,.err:empty,.tstate:empty,.inorder:empty{display:none}
.tracker{margin:0 16px 16px;padding:16px;border:1px solid var(--line);border-radius:14px;background:var(--surface)}
.tracker h2{margin:0;font-size:17px;font-weight:600}
.tstate{margin:8px 0 0;color:var(--ink-2);font-size:15px}
.tracker ul{margin-top:8px}
.tracker li{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;padding:10px 0}
.tracker li+li{border-top:1px solid var(--line)}
.tw{display:flex;flex-direction:column;min-width:0;overflow-wrap:anywhere}
.tracker .pill{flex:none}
.tn{font-size:15px;font-weight:600}
.tm,.tnote{font-size:13px;color:var(--ink-2);font-variant-numeric:tabular-nums}
.tnote,.task{color:var(--attention-ink)}
.task{font-size:13px;font-weight:600}
.voided .tn{text-decoration:line-through;color:var(--ink-2)}
.pill-served{--i:var(--i-check);padding:0 2px}.pill-served::before{background:var(--accent)}
.pay{margin:4px 0 0;padding-top:12px;border-top:1px solid var(--line);font-size:13px;color:var(--ink-2)}
.confirm{--i:var(--i-ok);display:grid;grid-template-columns:20px minmax(0,1fr);overflow-wrap:anywhere;column-gap:10px;margin:-4px -4px 16px;padding:12px;border-radius:10px;background:var(--accent-soft)}
.confirm::before{width:20px;height:20px;margin-top:1px;background:var(--accent)}
.confirm p{margin:0}
.ct{font-size:15px;font-weight:600}
@media (prefers-reduced-motion:no-preference){.confirm,.inorder{animation:in .2s ease-out}.order{animation:up .2s ease-out}}
@keyframes in{from{translate:0 -4px;opacity:.4}}
@keyframes up{from{translate:0 32px}}
.add{display:inline-flex;align-items:center;gap:6px;min-height:44px;padding:0 14px 0 10px;border:1px solid var(--brand);border-radius:10px;background:var(--surface);color:var(--brand);font-size:15px;font-weight:600;cursor:pointer;transition:background-color .15s ease-out;touch-action:manipulation}
.add:active{background:var(--surface-2);transform:translateY(1px)}
.add:disabled{border-color:var(--line);color:var(--ink-2);cursor:default;transform:none}
.inorder{--i:var(--i-check);display:inline-flex;align-items:center;gap:4px;margin-top:8px;font-size:13px;font-weight:600;color:var(--accent);font-variant-numeric:tabular-nums}
.dock{position:fixed;inset:auto 0 0;z-index:30;padding:12px 16px calc(12px + env(safe-area-inset-bottom));background:var(--bg);border-top:1px solid var(--line);box-shadow:0 -8px 24px -16px rgb(var(--shadow)/.3)}
.dock:has(>[hidden]),.order:not([hidden])~.dock{display:none}
.bar{display:flex;align-items:center;gap:12px;width:100%;max-width:38rem;min-height:52px;margin:0 auto;padding:0 16px;border:0;border-radius:10px;background:var(--brand);color:var(--brand-ink);font-size:16px;font-weight:600;text-align:left;cursor:pointer;touch-action:manipulation}
.bar:active{transform:translateY(1px)}
.count{display:inline-grid;place-items:center;min-width:26px;height:26px;padding:0 6px;border-radius:999px;background:var(--brand-ink);color:var(--brand);font-size:13px;font-variant-numeric:tabular-nums}
.bl{flex:1}
.bv{display:inline-flex;align-items:center;gap:4px;font-size:15px}
.scrim{display:none}.order:not([hidden])~.scrim{display:block}
body:has(.order:not([hidden])){overflow:hidden}
.grab{flex:none;width:36px;height:4px;margin:8px auto 0;border-radius:999px;background:var(--line)}
.shead{display:flex;align-items:baseline;justify-content:space-between;padding:12px 16px 4px}
.shead h2{margin:0;font-size:20px;font-weight:600}
.order:focus{outline:none}
.order .sheet-body{min-height:0;padding:0 16px 16px;overscroll-behavior:contain}
.cl{padding:16px 0}
.cl+.cl{border-top:1px solid var(--line)}
.ctop{display:flex;justify-content:space-between;gap:12px}
.cprice{flex:none;font-weight:600;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.cprice s{display:block}.cprice:has(s){color:var(--attention-ink)}
.crow{display:flex;justify-content:space-between;align-items:center;margin-top:8px}
.stepper{display:inline-flex;align-items:center;border:1px solid var(--line);border-radius:10px;background:var(--surface-2)}
.step{display:grid;place-items:center;width:44px;height:44px;border:0;background:none;color:var(--ink);font-size:20px;line-height:1;cursor:pointer;touch-action:manipulation}
.q{min-width:28px;text-align:center;font-weight:600;font-variant-numeric:tabular-nums}
.rm{--i:var(--i-trash);display:inline-flex;align-items:center;gap:6px;min-height:44px;padding:0 4px 0 8px;border:0;background:none;color:var(--ink-2);font-size:15px;cursor:pointer}
.fl{display:flex;flex-direction:column;gap:4px;margin-top:12px;font-size:13px;color:var(--ink-2)}
.fh{display:flex;flex-wrap:wrap;justify-content:space-between;gap:0 8px}
.note{display:block;resize:none;field-sizing:content;min-height:72px}
.fname{padding-top:16px;border-top:1px solid var(--line);font-size:15px;font-weight:600;color:var(--ink)}
.cl+.fname,#cart:empty+.fname{margin-top:8px}
.order .sheet-foot{display:block}
.order .pay{margin:0 0 12px;padding:0;border:0}
.err{margin:0 0 12px;padding:10px 12px;border-radius:10px;background:var(--attention-soft);color:var(--attention-ink);font-size:15px;font-weight:600}
.actions{display:grid;grid-template-columns:1fr 1.3fr;gap:8px}
.actions .btn{min-height:52px;font-size:16px}
.said[data-tone]{background:var(--surface-2);color:var(--ink)}`);

/**
 * The cart, the name, placing the order, and the order tracker (spec 06, steps 1,
 * 2, 3 and 5; #70, proposed, S-40). Plain DOM, no framework, so it costs about
 * 6KB on the page (spec 02's budget). The token comes from the address, the
 * session from the scan it makes on load: the page itself carries neither.
 * Everything a customer typed or a menu says is put on the page as text, never
 * as markup. The cart lives in the page only; what the phone remembers is the
 * customer's name, per session, so the next party at the table starts blank.
 * Messages go where they belong, never over the page (S-41): the order's
 * confirmation at the top of the tracker, a problem with the order inside the
 * sheet above its buttons, the waiter's answer under the header. Each row that is
 * in the cart says how many.
 * The tracker is polled from an uncached endpoint every 5 seconds *(proposed)*,
 * only while the page is showing, one poll at a time, each given up after 4
 * seconds, so a slow line can't pile them up or land an older answer over a newer
 * one: a tick during a poll is skipped, and a poll asked for after an order runs
 * once the one in flight is done. "Call a waiter" *(proposed, #77)* posts to its own
 * endpoint, one call at a time. The call itself is the server's (#97): the tracker
 * says whether one is pending, so the page shows it from then (after a reload, or on
 * another phone, too) until staff dismiss it or the session ends. What it says goes
 * in the status line it shares with the join (#98) and a failed order, and replaces
 * or clears only its own words there. A session the table has left behind (staff
 * cleared it, or another party opened a new one) is said to have ended, and the
 * next Add or Place order joins the table's fresh one and clears the name. Each line
 * remembers the session it was added in: lines from another one are sent only after
 * the guest has been told and places the order again (#85).
 * Each submission has an id of its own (#84), kept until it is answered as placed,
 * so a retry is the same submission and the server places it once. While the last
 * answer was lost, a retry goes to the session it was first sent to, even one that
 * has ended, where the server can say whether it was placed.
 * A reload doesn't lose that submission (#136): while its answer is unknown, the
 * cart as it stands, the id, the session it went to and the voids counted at the
 * start are kept in sessionStorage (this tab only, so a new tab starts clean), under
 * a key of the table's token. Any answer ends that, a refusal included: a refused
 * cart is the page's only. They are read back once the first join has answered, and
 * only if they name this table and the very session just joined, in a shape the page
 * would have made; anything else is deleted unread. A page that can't use storage
 * works as before.
 */
export const ORDER_SCRIPT = `(() => {
  const api = (path) => "/api/t/" + encodeURIComponent(location.pathname.split("/")[2]) + path;
  const $ = (id) => document.getElementById(id);
  const form = $("order");
  const fields = form.elements;
  const error = $("order-error");
  const bar = $("cart-open");
  const count = $("cart-count");
  const size = $("cart-items");
  const list = $("cart");
  const tracker = $("tracker");
  const title = $("tracker-title");
  const tableName = $("table-name");
  const confirmed = $("tracker-confirm");
  const waiter = $("call-waiter");
  const waiterSaid = $("waiter-status");
  const feedList = $("tracker-list");
  const feedState = $("tracker-state");
  const adds = [...document.querySelectorAll("button[data-item]")];
  // Every price the menu shows for a dish (#96).
  const seenOf = (button) => button.dataset.seen || button.dataset.price || "";
  const make = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  // The sheet is a modal for keyboard users: opening it moves focus to the sheet
  // itself, not to a control (the bar that opened it disappears), Tab stays inside
  // it, and closing it hands focus back (#119).
  const openSheet = () => {
    if (!form.hidden) return;
    form.hidden = false;
    form.focus();
  };
  const closeSheet = () => {
    if (form.hidden) return;
    form.hidden = true;
    if (!bar.hidden && bar.focus) bar.focus();
  };
  // With nothing left in the cart there is no sheet to show the message in.
  const fail = (text) => {
    if (cart.length > 0) { error.textContent = text; openSheet(); return; }
    waiterSaid.dataset.tone = "error";
    waiterSaid.textContent = text;
  };
  // The waiter call (#97): whether it is pending, and the words it last put in the
  // status line, which it changes only while they are still there.
  let called = false;
  let own = "";
  const say = (text, tone) => {
    own = text;
    waiterSaid.textContent = text;
    if (tone) waiterSaid.dataset.tone = tone; else delete waiterSaid.dataset.tone;
  };
  const showCall = (pending, text) => {
    called = pending;
    if (pending) waiter.dataset.called = ""; else delete waiter.dataset.called;
    if (waiterSaid.textContent === own) say(text);
  };
  const sent = "Your table's call has been sent to the staff.";
  // A refusal shown there (#87) outlives the polls, and goes at the guest's next Add
  // or with the session, giving the line back to the call.
  const clearRefusal = () => { if (waiterSaid.textContent !== own) say(called ? sent : ""); };
  // A poll asked before this moved on is out of date: its answer is dropped.
  let epoch = 0;
  const times = (quantity, name) => quantity + " \\u00d7 " + name;
  let session = null;
  let ended = false;
  let cart = [];
  // The submission's id, and the session it went to while its answer is unknown.
  let request = null;
  let asked = null;
  // A retry's confirmation, kept when the poll after it finds the session ended.
  let keep = false;
  // Not crypto.randomUUID: older phones, and plain http, don't have it.
  const newId = () => "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16));
  // The submission kept across a reload (#136), while its answer is unknown: the whole
  // cart goes back to the session it was sent to. An answered one isn't kept, so its
  // lines can't come back as another session's. Storage can be refused or full: then
  // there is only memory, as before.
  const token = decodeURIComponent(location.pathname.split("/")[2] || "");
  const slot = "order-pending:" + token;
  const persist = () => {
    try {
      if (!asked || cart.length === 0) return sessionStorage.removeItem(slot);
      sessionStorage.setItem(slot, JSON.stringify({
        token,
        session: asked,
        request,
        name: fields.name.value.trim(),
        voids: voidsBefore,
        lines: cart.map((line) => ({ id: line.id, name: line.name, price: line.price, seen: line.seen, quantity: line.quantity, note: line.note })),
      }));
    } catch {}
  };
  const text = (value, most) => typeof value === "string" && value.length <= most;
  // Read back only what this page could have written for this table and session.
  const saved = () => {
    let value = null;
    try {
      const stored = sessionStorage.getItem(slot);
      sessionStorage.removeItem(slot);
      value = stored && JSON.parse(stored);
    } catch { return null; }
    const ok = value && typeof value === "object" && value.token === token && value.session === session
      && text(value.request, 64) && value.request && text(value.name, 100)
      && Array.isArray(value.lines) && value.lines.length > 0 && value.lines.length <= 20
      && value.lines.every((line) => line && text(line.id, 64) && text(line.name, 200) && text(line.price, 40) && text(line.seen || "", 100) && text(line.note, 200)
        && Number.isInteger(line.quantity) && line.quantity >= 1 && line.quantity <= 20)
      && new Set(value.lines.map((line) => line.id)).size === value.lines.length
      && value.voids && typeof value.voids === "object" && Object.values(value.voids).every((n) => Number.isInteger(n) && n >= 0);
    return ok ? value : null;
  };
  // The session the page is now in. A new one asks for the name again.
  const enter = (next) => {
    if (session && next !== session) { fields.name.value = ""; last = ""; epoch++; items = []; showCall(false, ""); clearRefusal(); }
    session = next;
    ended = false;
    for (const line of cart) line.from = line.from || next;
  };
  const scan = async () => {
    const response = await fetch(api("/session"), Object.assign({ method: "POST" }, AbortSignal.timeout && { signal: AbortSignal.timeout(8000) }));
    if (!response.ok) throw Object.assign(new Error(String(response.status)), { status: response.status, wait: Number(response.headers && response.headers.get("retry-after")) || 0 });
    const scanned = await response.json();
    tableName.textContent = scanned.table || "";
    tableName.hidden = !scanned.table;
    return scanned.session;
  };
  // Given up after 8 seconds, body included, on phones without AbortSignal.timeout
  // too: an answer that comes later is dropped, not entered.
  const join = async () => {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("late")), 8000); });
    try { enter(await Promise.race([scan(), late])); } finally { clearTimeout(timer); }
    try { fields.name.value = localStorage.getItem("order-name:" + session) || fields.name.value; } catch {}
  };

  const draw = () => {
    persist();
    const total = cart.reduce((sum, line) => sum + line.quantity, 0);
    bar.hidden = cart.length === 0;
    count.textContent = String(total);
    size.textContent = total + (total === 1 ? " item" : " items");
    bar.setAttribute("aria-label", "Your order, " + size.textContent);
    if (cart.length === 0) form.hidden = true;
    for (const button of adds) {
      const line = cart.find((other) => other.id === button.dataset.item);
      if (!button.mark) {
        const left = line && button.closest("li") && button.closest("li").querySelector(".left");
        if (!left) continue;
        button.mark = left.appendChild(make("span", "", "inorder ico"));
      }
      button.mark.textContent = line ? line.quantity + " in your order" : "";
    }
    // The rows are drawn again, so the control that had focus is found again (#119).
    const had = list.contains(document.activeElement);
    const kept = had && document.activeElement.dataset.f;
    let again = form;
    list.replaceChildren(...cart.map((line) => {
      const row = make("li", undefined, "cl");
      const top = make("div", undefined, "ctop");
      top.append(make("span", line.name, "name"));
      // Changed since the guest saw it (#96): then, struck, over now.
      const cost = make("span", undefined, "cprice");
      if (line.was) cost.append(make("span", "was ", "sr"), make("s", line.was), make("span", " now ", "sr"));
      cost.append(make("span", (line.was ? line.seen : line.price) + (line.quantity > 1 ? " each" : "")));
      if (line.price) top.append(cost);
      const change = (by, label) => {
        const button = make("button", by < 0 ? "\\u2212" : "+", "step");
        button.type = "button";
        button.setAttribute("aria-label", label + line.name);
        button.dataset.f = line.id + by;
        if (button.dataset.f === kept) again = button;
        button.addEventListener("click", () => {
          line.quantity = Math.min(20, line.quantity + by);
          if (line.quantity < 1) cart = cart.filter((other) => other !== line);
          error.textContent = "";
          draw();
        });
        return button;
      };
      const stepper = make("div", undefined, "stepper");
      stepper.append(change(-1, "One fewer "), make("span", String(line.quantity), "q"), change(1, "One more "));
      const remove = make("button", "Remove", "rm ico");
      remove.type = "button";
      remove.setAttribute("aria-label", "Remove " + line.name);
      remove.addEventListener("click", () => { cart = cart.filter((other) => other !== line); error.textContent = ""; draw(); });
      const controls = make("div", undefined, "crow");
      controls.append(stepper, remove);
      // A textarea, so a long note shows whole, but one line of text (#99).
      const note = make("textarea", undefined, "input note");
      const used = make("span");
      const showUsed = () => {
        const size = note.value.length;
        used.textContent = size + " of 200 characters" + (size >= 200 ? ". That's the limit." : "");
      };
      note.maxLength = 200;
      note.rows = 2;
      note.placeholder = "For example, no onions";
      note.value = line.note;
      note.setAttribute("aria-label", "Note for " + line.name + ", up to 200 characters");
      note.addEventListener("input", () => {
        if (note.value.includes("\\n")) note.value = note.value.replace(/\\s*\\n\\s*/g, " ");
        line.note = note.value;
        persist();
        showUsed();
      });
      showUsed();
      const label = make("label", undefined, "fl");
      const head = make("span", undefined, "fh");
      head.append(make("span", "Kitchen note (optional)"), used);
      label.append(head, note);
      row.append(top, controls, label);
      return row;
    }));
    if (had && !form.hidden) again.focus();
  };

  const words = { placed: "Placed", cooking: "Cooking", done: "Done", delivered: "Served", voided: "Voided" };
  const pills = { placed: "placed", cooking: "cooking", done: "done", delivered: "served ico", voided: "voided" };
  // The items last polled. A confirmation comes down once the session has more voided
  // lines of a dish it names than when its submission was made (#99).
  let items = [];
  let dishes = [];
  let voidsBefore = {};
  const voids = () => items.reduce((counts, item) => { if (item.status === "voided") counts[item.name] = (counts[item.name] || 0) + 1; return counts; }, Object.create(null));
  let shown = false;
  let last = "";
  let polling = false;
  let again = false;
  const poll = async (fresh) => {
    if (!session) return;
    if (polling) { again = again || fresh; return; }
    polling = true;
    const at = epoch;
    try {
      const response = await fetch(api("/tracker"), AbortSignal.timeout ? { signal: AbortSignal.timeout(4000) } : {});
      if (!response.ok) return;
      const feed = await response.json();
      const text = JSON.stringify(feed);
      if (at !== epoch || text === last) return;
      last = text;
      ended = feed.session !== session;
      // Reopened: a line added meanwhile, whose own join failed, is this session's.
      if (!ended) for (const line of cart) line.from = line.from || session;
      if (ended) { if (called || own) showCall(false, ""); clearRefusal(); }
      else if (!!feed.waiter !== called) showCall(!called, called ? "The staff have seen your table's call." : sent);
      items = ended ? [] : feed.items;
      const voided = voids();
      if (dishes.some((name) => (voided[name] || 0) > (voidsBefore[name] || 0))) confirmed.replaceChildren();
      title.hidden = items.length === 0;
      if (!ended) shown = items.length > 0;
      if (!ended) keep = false;
      else if (!keep) confirmed.replaceChildren();
      tracker.hidden = !shown && !confirmed.textContent;
      feedState.textContent = ended ? "This table's session has ended. Add an item to start a new one." : "";
      feedList.replaceChildren(...items.map((item) => {
        const row = make("li", undefined, item.status === "voided" ? "voided" : "");
        const what = make("div", undefined, "tw");
        what.append(make("span", times(item.quantity, item.name), "tn"), make("span", item.customer + " at " + item.time, "tm"));
        if (item.note) what.append(make("span", "Note: " + item.note, "tnote"));
        if (item.status === "voided") what.append(make("span", "Ask a member of staff about this item.", "task"));
        row.append(what, make("span", words[item.status] || item.status, "pill pill-" + (pills[item.status] || "neutral")));
        return row;
      }));
    } catch {} finally {
      polling = false;
      if (again) { again = false; poll(); }
    }
  };

  // The first join (#98): a failed one is retried 5 times, after 2, 5, 10, 20 and 40
  // seconds (a rate limit's Retry-After if longer), then left to "Try again".
  // Any other 4xx (a code that no longer works, ordering off, an archived table)
  // is final: the plain menu, no message.
  const delays = [2000, 5000, 10000, 20000, 40000];
  const retry = make("button", "Try again", "btn");
  retry.type = "button";
  const problem = make("span");
  let tries = 0;
  let waiting = null;
  let connecting = false;
  let first = true;
  // A reload after a lost answer (#136): the cart and its id come back, to be sent
  // again to the session they first went to (this one, or it isn't read). Its dishes
  // show today's name and price where the menu still has them, and stay in it
  // where it doesn't: the server finds a placed order by its id before it looks at
  // availability, and a dish that can't be ordered now is refused there, by name.
  const restore = () => {
    const value = saved();
    if (!value || request || cart.length > 0) return;
    cart = value.lines.map((line) => {
      const button = adds.find((other) => other.dataset.item === line.id);
      const seen = line.seen || line.price;
      const now = button ? { name: button.dataset.name, price: button.dataset.price || "", seen: seenOf(button) } : {};
      // Repriced since: struck against what was sent, and sent at today's (#96).
      return Object.assign(line, { seen }, now, { was: line.seen && now.seen !== undefined && now.seen !== seen ? seen : "", from: session });
    });
    request = value.request;
    asked = session;
    voidsBefore = value.voids;
    if (!fields.name.value) fields.name.value = value.name;
    persist();
    draw();
    fail("Your last order may not have gone through. Check it, then place it again: if it was placed, you'll see it confirmed.");
  };
  // Never disabled or moved while it is up: either would drop a keyboard's focus.
  const connect = () => {
    if (connecting) return;
    connecting = true;
    clearTimeout(waiting);
    join().then(() => {
      if (first) { first = false; restore(); }
      waiterSaid.replaceChildren();
      delete waiterSaid.dataset.tone;
      for (const button of adds) button.hidden = false;
      waiter.hidden = false;
      poll();
      setInterval(() => { if (!document.hidden) poll(); }, 5000);
      document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
    }, (failure) => {
      connecting = false;
      const refused = failure.status >= 400 && failure.status < 500 && failure.status !== 408 && failure.status !== 429;
      if (refused) { delete waiterSaid.dataset.tone; return waiterSaid.replaceChildren(); }
      const more = tries < delays.length;
      waiterSaid.dataset.tone = "error";
      problem.textContent = more ? "Couldn't reach the table. Trying again\u2026 " : "Ordering isn't available right now. Check your connection and try again. ";
      if (waiterSaid.children[0] !== problem) waiterSaid.replaceChildren(problem, retry);
      if (more) waiting = setTimeout(connect, Math.min(60000, Math.max(delays[tries++], (failure.wait || 0) * 1000)));
    });
  };
  retry.addEventListener("click", () => { tries = 0; connect(); });
  connect();

  document.addEventListener("click", async (event) => {
    const button = event.target instanceof Element && event.target.closest("button[data-item]");
    if (!button || button.disabled) return;
    const line = cart.find((other) => other.id === button.dataset.item);
    if (line) line.quantity = Math.min(20, line.quantity + 1);
    else if (cart.length >= 20) return fail("An order can have up to 20 different items.");
    else cart.push({ id: button.dataset.item, name: button.dataset.name, price: button.dataset.price || "", seen: seenOf(button), quantity: 1, note: "", from: ended ? null : session });
    error.textContent = "";
    clearRefusal();
    confirmed.replaceChildren();
    draw();
    if (ended) await join().then(() => { last = ""; return poll(true); }, () => {});
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeSheet();
    if (event.key !== "Tab" || form.hidden) return;
    const reach = [...form.querySelectorAll("button:not(:disabled), input, textarea")];
    const at = document.activeElement;
    const back = event.shiftKey;
    if (!form.contains(at) || at === reach[back ? 0 : reach.length - 1] || (back && at === form)) {
      event.preventDefault();
      reach[back ? reach.length - 1 : 0].focus();
    }
  });
  waiter.addEventListener("click", async () => {
    if (waiter.disabled) return;
    waiter.disabled = true;
    try {
      const response = await fetch(api("/waiter"), { method: "POST" });
      if (!response.ok) throw new Error(String(response.status));
      const next = (await response.json()).session;
      if (next !== session) enter(next);
      say(sent);
      showCall(true, sent);
      epoch++;
      last = "";
      poll(true);
    } catch {
      say("That didn't go through. Check your connection and try again.", "error");
    } finally {
      waiter.disabled = false;
    }
  });
  bar.addEventListener("click", () => { error.textContent = ""; openSheet(); });
  $("order-cancel").addEventListener("click", closeSheet);
  $("order-scrim").addEventListener("click", closeSheet);
  // The guest has been told: the cart is this session's now.
  const keepCart = () => { for (const line of cart) line.from = session; };
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (cart.length === 0) return;
    // Disabling it drops focus from it: given back below if the sheet stays open (#119).
    const held = form.contains(document.activeElement);
    fields.place.disabled = true;
    try {
      if (ended && !asked) await join();
      // A retry goes to its own session, so it can't land in the next one.
      if (!asked && cart.some((line) => line.from !== session)) {
        keepCart();
        poll(true);
        return fail("This table's session has ended. Check your order and your name, then place it again if you're still at this table.");
      }
      // Read after joining, which may have cleared it.
      const name = fields.name.value.trim();
      if (!name) return fail("Enter a name for the waiter.");
      const retrying = asked;
      asked = asked || session;
      const to = asked;
      if (!request) voidsBefore = voids();
      request = request || newId();
      persist();
      const body = new URLSearchParams();
      for (const line of cart) {
        body.append("item", line.id);
        body.append("quantity", String(line.quantity));
        body.append("note", line.note);
        body.append("seen", line.seen);
      }
      body.set("name", name);
      body.set("session", to || "");
      body.set("request", request);
      const response = await fetch(api("/orders"), { method: "POST", body });
      const answer = await response.json().catch(() => ({}));
      if (answer.placed || (answer.error && response.status < 500)) { asked = null; persist(); }
      if (response.status === 201 && answer.placed) {
        request = null;
        keep = !!retrying;
        try { localStorage.setItem("order-name:" + to, name); } catch {}
        cart = [];
        error.textContent = "";
        draw();
        dishes = answer.placed.lines.map((line) => line.name);
        confirmed.replaceChildren(make("p", "Ordered: " + answer.placed.lines.map((line) => times(line.quantity, line.name)).join(", ") + ".", "ct"));
        tracker.hidden = false;
        if (tracker.scrollIntoView) tracker.scrollIntoView({ block: "start" });
        last = "";
        poll(true);
        return;
      }
      if (answer.code === "session_changed" || answer.code === "already_placed") request = null;
      if (answer.code === "session_changed") {
        await join().catch(() => {});
        keepCart();
      }
      if (answer.code === "price_changed") {
        // Today's prices, the old struck, to be placed again (#96).
        for (const moved of answer.lines || []) {
          for (const line of cart) if (line.id === moved.item) Object.assign(line, { was: line.seen, price: moved.price, seen: moved.seen });
          for (const button of adds) if (button.dataset.item === moved.item) Object.assign(button.dataset, { price: moved.price, seen: moved.seen });
        }
        draw();
      }
      if (answer.code === "unavailable") {
        // The item is sold out: out of the cart, and its Add can't be pressed on this open page (#87).
        const gone = adds.filter((button) => button.dataset.item === answer.item);
        const named = cart.find((line) => line.id === answer.item) || (gone[0] && gone[0].dataset);
        cart = cart.filter((line) => line.id !== answer.item);
        draw();
        for (const button of gone) { button.disabled = true; button.textContent = "Not available"; button.append(make("span", " " + button.dataset.name, "sr")); }
        fail("Sorry, " + (named ? named.name : "that item") + " isn't available right now. It was taken out of your order.");
        // With the cart empty the message is on the page, not in the sheet: bring it into view.
        if (cart.length === 0 && waiterSaid.scrollIntoView) waiterSaid.scrollIntoView({ block: "center" });
        return;
      }
      fail(answer.error || "That didn't go through. Try again.");
    } catch {
      fail("That didn't go through. Check your connection and try again.");
    } finally {
      fields.place.disabled = false;
      if (held && !form.hidden && !form.contains(document.activeElement)) fields.place.focus();
    }
  });
})();`;

const orderScript = trusted(ORDER_SCRIPT);

/**
 * Under the header, on a table's page only: the waiter's answer, then the
 * table's orders, above the chips so a guest who just ordered finds them first.
 * Both stay empty and hidden until the script fills them.
 */
const trackerBlock = html`<p id="waiter-status" class="said" role="status"></p>
<section id="tracker" class="tracker" aria-live="polite" hidden><div id="tracker-confirm" class="confirm ico"></div><h2 id="tracker-title" hidden>Your table's orders</h2><p id="tracker-state" class="tstate"></p><ul id="tracker-list"></ul><p class="pay">Pay at the table with your waiter as usual.</p></section>
`;

const waiterButton = trusted(
  `<button type="button" id="call-waiter" class="waiter" hidden>${icon(BELL, "icon bell")}${icon(
    `${BELL}<path d="M22 8c0-2.3-.8-4.3-2-6"/><path d="M4 2C2.8 3.7 2 5.7 2 8"/>`,
    "icon ring",
  )}<span class="w0">Call a waiter</span><span class="w1">Waiter called</span></button>`,
);

/**
 * The sheet owns the bottom of the screen while it is open (S-41): a scrim over
 * the menu, the lines and the name scrolling, and Keep browsing and Place order
 * pinned in its own footer, so nothing can cover them. The cart bar hides.
 */
const orderBlock = html`
<style>${orderStyles}</style>
<svg hidden><symbol id="i-plus" viewBox="0 0 24 24"><path d="M5 12h14"/><path d="M12 5v14"/></symbol></svg>
<form id="order" class="sheet order" role="dialog" aria-modal="true" aria-label="Your order" tabindex="-1" hidden>
<div class="grab"></div>
<div class="shead"><h2>Your order</h2><span id="cart-items" class="muted"></span></div>
<div class="sheet-body"><ul id="cart"></ul>
<label class="fl fname">Name for the waiter <input name="name" maxlength="100" required autocomplete="given-name" class="input"></label></div>
<div class="sheet-foot"><p id="order-error" class="err" role="alert"></p><p class="pay">Pay at the table with your waiter as usual.</p>
<div class="actions"><button type="button" id="order-cancel" class="btn btn-secondary">Keep browsing</button><button name="place" class="btn btn-primary">Place order</button></div></div>
</form>
<div id="order-scrim" class="scrim"></div>
<div class="dock"><button type="button" id="cart-open" class="bar" hidden><span id="cart-count" class="count"></span><span class="bl">Your order</span><span class="bv">View${trusted(icon('<path d="m18 15-6-6-6 6"/>'))}</span></button></div>
<script>${orderScript}</script>
`;

type Item = Menu["categories"][number]["items"][number];

/** The struck-through normal price, when this line has one, then the price now. */
const slot = ({ was, now }: PromotionSlot) =>
  html`${was !== undefined && html`<span class="sr">was </span><s>${was}</s> <span class="sr">now </span>`}${now}`;

/** What the cart shows beside a line: the price the menu shows, in the restaurant's currency mode. */
const shownPrice = (item: Item, { currencyMode, pricing }: Menu) =>
  item.special
    ? promotionDisplay(item, item.special, currencyMode, pricing).main.now
    : priceDisplay(item, currencyMode, pricing).main;

const priceCell = (item: Item, { currencyMode, pricing }: Menu) => {
  if (item.special) {
    const { main, sub } = promotionDisplay(item, item.special, currencyMode, pricing);
    return html`<span class="price">${slot(main)}${sub && html`<span class="sub">${slot(sub)}</span>`}</span>`;
  }
  const { main, sub } = priceDisplay(item, currencyMode, pricing);
  return html`<span class="price">${main}${sub && html`<span class="sub">${sub}</span>`}</span>`;
};

/**
 * The 320px file, shown at 64px: fixed width and height so the text doesn't move
 * when it arrives, and lazy so a long menu doesn't fetch every photo up front.
 * Empty alt, because the name is beside it.
 */
const thumbnail = ({ photoKey }: Item) =>
  photoKey !== null &&
  html`<img class="thumb" src="${photoUrls(photoKey).thumb}" width="64" height="64" loading="lazy" decoding="async" alt="">`;

const PLUS = trusted('<svg class="icon"><use href="#i-plus"/></svg>');

/**
 * Every price the menu shows for an item now, as an order sends it back to be
 * compared (#96): left off where it is the cart's own price, as under one line.
 */
const seenPrices = (item: Item, { currencyMode, pricing }: Menu, price: string) => {
  const { usd, zig } = pricesNow(item, item.special, pricing);
  const seen = shownPrices({ usd, zig: zig?.amount ?? null }, currencyMode);
  return seen !== price && html` data-seen="${seen}"`;
};

/**
 * Hidden until the script has joined the table's session: without JavaScript, or
 * with a code that no longer works, the page is the plain menu. Only on an item
 * that can be ordered now; the order endpoint checks again, prices included.
 */
const addButton = (item: Item, menu: Menu, ordering: boolean) => {
  if (!ordering || !item.available) return false;
  const price = shownPrice(item, menu);
  return html`<button type="button" class="add" data-item="${item.id}" data-name="${item.name}" data-price="${price}"${seenPrices(item, menu, price)} hidden>${PLUS}Add<span class="sr"> ${item.name}</span></button>`;
};

/** Photo on the left; name and description, then price and Add on the right (S-41). */
const itemRow = (item: Item, menu: Menu, ordering: boolean) => html`<li${!item.available && html` class="sold-out"`}>
${thumbnail(item)}<div class="body"><div class="left"><span class="name">${item.name}${item.special && html` <em class="tag">${item.special.title ?? "Special"}</em>`}${!item.available && html` <em class="tag">Sold out</em>`}</span>${item.description && html`<p class="desc">${item.description}</p>`}</div>
<div class="right">${priceCell(item, menu)}${addButton(item, menu, ordering)}</div></div>
</li>`;

/** Only on a table's page (spec 03), and only while booking is on. */
const bookAgainLine = (path: string | null) =>
  path === null ? "" : html`<p class="book-again"><a href="${path}">Book again</a></p>\n`;

/** Sold-out items stay on the page, after the rest of their category (spec 02). */
const availableFirst = (items: Item[]) =>
  [...items].sort((a, b) => Number(!a.available) - Number(!b.available));

/**
 * Whatever is on special now, at the top (spec 02). Each promoted item is also in
 * its own category, with the same price, so the two never disagree. A bundle is
 * only here: it has no category on the page.
 */
function specialsSection(menu: Menu, ordering: boolean) {
  const onSpecial = availableFirst(
    [
      ...menu.categories.flatMap((category) => category.items).filter((item) => item.special),
      ...menu.bundles,
    ],
  );
  if (onSpecial.length === 0) return null;
  return html`<section id="specials">
<h2>Specials</h2>
<ul>${onSpecial.map((item) => itemRow(item, menu, ordering))}</ul>
</section>`;
}

function menuPage(menu: Menu, bookAgain: string | null, ordering: boolean) {
  const shown = menu.categories.filter((category) => category.items.length > 0);
  const specials = specialsSection(menu, ordering);
  // Anchors are positions, not ids from the database: nothing internal on the page.
  const anchorOf = (index: number) => `c${index + 1}`;
  const sections = shown.map(
    (category, index) => html`<section id="${anchorOf(index)}">
<h2>${category.name}</h2>
<ul>${availableFirst(category.items).map((item) => itemRow(item, menu, ordering))}</ul>
</section>`,
  );
  // A plain list of anchors, so it works without JavaScript (spec 02).
  const jumpBar =
    (sections.length > 0 || specials) &&
    html`<nav aria-label="Menu sections">${specials && html`<a href="#specials">Specials</a>`}${shown.map(
      (category, index) => html`<a href="#${anchorOf(index)}">${category.name}</a>`,
    )}</nav>`;

  return page(
    menu.restaurantName,
    html`<header class="head"><div class="hrow"><div><h1>${menu.restaurantName}</h1>
${ordering && trusted('<p id="table-name" class="table" hidden></p>')}${menu.wifiName && html`<p class="wifi">${WIFI}Wi-Fi: ${menu.wifiName}</p>`}
${bookAgainLine(bookAgain)}</div>${ordering && waiterButton}</div></header>
${ordering && trackerBlock}${jumpBar}
<div class="sections">${specials}
${sections.length > 0 || specials ? sections : html`<p>This menu isn't up yet.</p>`}</div>`,
    ordering ? orderBlock : null,
  );
}

const noSuchMenu = page(
  "Menu not found",
  html`<header class="head"><h1>Menu not found</h1>
<p>Check the link, or ask a member of staff for the menu.</p></header>`,
);

/** A table's code that no longer leads anywhere: regenerated, archived or never made. */
const codeOutOfDate = page(
  "Code out of date",
  html`<header class="head"><h1>This code is out of date</h1>
<p>Ask a member of staff for help.</p></header>`,
);

/**
 * The page for a token, or null if it names no restaurant. Everything the token
 * leads to is in here, so the response caches whole. Its tag is the restaurant's,
 * not the token's: the editor knows only the restaurant, and a table's token
 * must refresh with the rest.
 */
async function cachedPage(kind: PublicTokenKind, token: string) {
  "use cache";
  const tenant =
    token === BUILD_SAMPLE_TOKEN ? undefined : await resolvePublicToken(kind, token);
  if (!tenant) {
    // No restaurant means no tag, and so nothing to revalidate it.
    cacheLife("minutes");
    return null;
  }

  // Prices only change on a save, but a special's window opens and closes without
  // one, and a render overlapping a save can store the old page after the tag has
  // expired. expire is the same as revalidate so that this is a ceiling: otherwise
  // the first visit after a quiet spell would still get the old page.
  cacheLife({ revalidate: FRESH_FOR_SECONDS, expire: FRESH_FOR_SECONDS });
  cacheTag(menuTag(tenant.restaurantId));
  const table = kind === "table";
  const bookAgain = table ? await bookAgainPath(tenant) : null;
  // Only a table's code takes orders: the generic menu never does (spec 03).
  return menuPage(await getMenu(tenant), bookAgain, table).toString();
}

export async function publicMenuResponse(kind: PublicTokenKind, token: string) {
  const menu = await cachedPage(kind, token);
  const missing = kind === "table" ? codeOutOfDate : noSuchMenu;
  return new Response(menu ?? missing.toString(), {
    status: menu === null ? 404 : 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}
