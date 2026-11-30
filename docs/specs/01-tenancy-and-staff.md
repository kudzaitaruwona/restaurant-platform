# 01 · Tenancy, Staff and Platform Admin

**Phase 1.** Everything else depends on this.

## Goal
Each restaurant is a fully isolated tenant. Staff log in to manage their restaurant. Kudzai (platform admin) can create restaurants and work inside any of them to hand-onboard the first venues.

## Users

| Who | Auth | Can do |
|-----|------|--------|
| Customer | None (anonymous) | View the menu, book, and (phase 6) order |
| Owner | Magic link, email code, or Google (S-27) | Everything for their own restaurant (S-26) |
| Staff | Magic link, email code, or Google (S-27) | Day-to-day service for their own restaurant: sold-out toggle, booking day-view actions, kitchen statuses, mark delivered, clear table, void and force-close (S-26) |
| Platform admin | Magic link, email code, or Google (S-27), separate table | Create restaurants and staff accounts, and act inside any restaurant ("impersonate") with every action audited |

## Decided
- Customers never have accounts. Orders attach to a table session, and bookings attach to a name and phone number.
- **Roles (S-26, supersedes S-16):** `staff.role` is `owner` or `staff`. The first staff record created for a restaurant is its owner. The database guarantees every restaurant always has at least one active owner, so the last owner can't be deactivated or demoted.
- **Owner only:** menu, categories, prices and specials; the exchange rate; staff management (add, deactivate, reactivate, change role, edit email before first sign-in; S-46); tables and QR regeneration; booking settings and closures; restaurant settings; the booking success metrics on the dashboard *(proposed, S-34: staff don't see them)*.
- "Owner only: menu" means managing it (a clarification of S-26, not a new rule). Staff see the item list read-only, with the sold-out toggle.
- **Owner and staff:** the sold-out toggle, every booking day-view action, kitchen statuses, mark delivered, clear table, and (phase 6) void and force-close with a required, audited reason.
- Role checks live in the app layer (`requireOwner(ctx)`). RLS stays tenant-only.
- Soft limit: one **owner** login on the standard plan; staff logins are unlimited. Show a notice instead of blocking. Enforce it only once pricing exists (D-08).
- Every protected action needs a tenant context (see "Tenant context and deferred auth").

## Requirements

### Tenant context and deferred auth (decided, S-25)
- `getTenantContext()` is the only source of tenant identity. It returns `{ restaurantId, staffId, role }`, and refuses inactive staff. For a platform admin inside a restaurant, `staffId` is the shadow row and the context also carries `platformAdminId`, which is what gets audited (S-29).
- `withTenant(ctx, fn)` runs `fn` in a transaction that first sets `app.restaurant_id`. Every tenant query goes through it.
- Until real login ships, `DEV_AUTH_BYPASS` makes `getTenantContext()` return a seeded identity. The seed has two restaurants, each with one owner and one staff member, and a dev-only switcher swaps between them.
- **The app refuses to start if `DEV_AUTH_BYPASS` is set in production**, with a test.
- Real login (Better Auth, below) replaces the bypass inside `getTenantContext()` only. No caller changes. It must ship before the first real venue is onboarded.

### Tenant isolation
- **Staff routes:** every query is scoped by `restaurant_id`, taken from the tenant context and never from a request parameter.
- **Public routes** (`/m/{menu_token}`, `/t/{qr_token}` and its ordering endpoints `POST /api/t/{qr_token}/session` and `POST /api/t/{qr_token}/orders` (S-40), `/r/{slug}/book`, `/b/{manage_token}`): there's no session, so the server resolves the tenant by looking up the token or slug. It then sets `app.restaurant_id` and runs every further query under RLS. The token is the only tenant input these routes accept. The lookup is a `SECURITY DEFINER` function per token type that returns only the restaurant's id (S-31).
- **Sign-in** has no tenant yet either. It finds staff by email through a `SECURITY DEFINER` function that returns only what a session needs (S-30).
- **Admin routes:** a platform admin works across tenants, so four routes take the restaurant ID from the URL, the only exceptions to taking it from the session (S-28). `POST /api/admin/restaurants/[restaurantId]/owner` passes it only to `platform_create_first_owner`, which refuses a restaurant that already has staff. `POST /api/admin/restaurants/[restaurantId]/enter` passes it only to `platform_enter_restaurant`, and from then on the ID comes from the session. `POST /api/admin/restaurants/[restaurantId]/qr-codes-printed` passes it only to `platform_set_qr_codes_printed` (S-33). `POST /api/admin/restaurants/[restaurantId]/invite` passes it, with the owner's id, only to `platform_start_owner_invite`, which reaches only an active owner of that restaurant who hasn't signed in yet *(proposed, S-42)*. All four sit behind `getPlatformAdminContext()`.
- **The admin path has its own database login,** `app_admin` (`DATABASE_URL_ADMIN`), which only the admin seam loads. Only it can run the `platform_*` functions or touch `admin_auth_*`. `app_tenant` can do neither, whatever it does to `app.restaurant_id` (S-28).
- **Staff sign-in has its own database login,** `app_staff_auth` (`DATABASE_URL_STAFF_AUTH`), which only sign-in loads. Only it can touch `staff_auth_*`, where a magic link is only a row, or run `staff_identity_by_email` and `staff_record_first_sign_in` (S-42). `app_tenant` can do neither, whatever it does to `app.restaurant_id` (S-28, S-30).
- **System routes** (the scheduled job and the Meta webhook, spec 05) work across all tenants. They use a separate database role with `BYPASSRLS`, whose credentials only those two route handlers load. They must still filter by `restaurant_id` explicitly whenever they act on one booking.
- Postgres RLS policies on every tenant table use `current_setting('app.restaurant_id')`, set per transaction.
- Composite foreign keys (see spec 00) are the backstop.
- **Test:** an automated test logs in as restaurant A and attempts reads and writes against B's IDs on every route. Each must fail.
- **Test:** every owner-only route returns 403 for a staff context. This lives in the same harness as the cross-tenant test.

### Staff auth (implemented last, per S-25)
- Passwordless sign-in (S-27): a magic link, an email one-time code, or Sign in with Google. No passwords are stored, so there is no password reset.
- *(Proposed, #92)* The sign-in form says so when a send or Google start fails (a bad address, a limit, or "couldn't send"), checks the address before asking for a code as it does for a link, and offers "Send a new link/code" on the waiting step after a 30-second pause, under the same server limits (S-30). A code that has had three wrong tries says it is used up and to request a new one. None of these words depends on whether the email has an account.
- *(Decided, #133)* After a code is requested, a refresh of the sign-in page returns to the code step while the code is still valid (10 minutes): the form keeps only the email and its expiry in this tab's `sessionStorage` (never `localStorage` or a cookie), offers "Use a different email" to clear it, and removes it on expiry or a successful sign-in. The same goes for the platform admin form (S-30 in detail, #133).
- Sign-in only succeeds for an email that already belongs to an active staff record (or a platform admin). There is no self sign-up, including through Google.
- *(Proposed, #116)* Signing in returns to the page that asked for it, only ever a page of the same session type on this site, by link, code or Google alike; a sign-in page visited while signed in goes straight on (S-30 in detail, #116).
- *(Proposed, #116)* A signed-in person keeps the staff shell on a refused or missing `/dashboard` page, which says who to ask and leads to Home. Outside the shell, staff on `/admin` get a refusal that leads to their dashboard. A platform admin who opens a `/dashboard` page, missing ones included, without having entered a restaurant is sent to `/admin` (#117); if the refusal shows instead, it leads there. Error boundaries offer a retry and never show the error's own words (#116).
- Session cookie: httpOnly, secure, SameSite=Lax. Sessions expire after 30 days idle *(proposed)*, because restaurant tablets stay logged in.
- Deactivating a staff member (`active = false`) kills their sessions immediately. Reactivating them (S-46) brings none back: they sign in again.
- How it's built, including the lookup before a tenant exists, where Better Auth's tables sit and the Origin check on writes: S-30. Email provider: D-09 *(proposed)*.

### Invites *(proposed, S-42)*
- An invite is an email telling someone they have an account and how to sign in. It creates no credential and no token: its link is `/login?email=<address>`, which only fills in the address, and signing in still emails a link or a code as above.
- Creating a restaurant's first owner emails them an invite (the restaurant is ready and they are its owner). Adding a staff member or an owner emails them one, naming the restaurant and who added them. Every way of creating them invites, because the sending is inside the functions that create them.
- A failed send never undoes the account. The screen says the email didn't go and offers "Send invite again", on the staff screen and on the owner card on `/admin`.
- *(Proposed, #117)* The button says what it will do: "Send invite" for someone who was never invited, "Send invite again" once one has gone out (or failed). The WhatsApp line on the owner card says the same: no invite yet, the email didn't go, or it was emailed; it isn't shown once the owner has joined. It is offered for anyone active who hasn't signed in yet. At most 3 invite emails per person per hour, the first included; Postgres holds the limit. Each resend is audited.
- `staff.first_signed_in_at` is set once, on the first successful sign-in, by staff sign-in's own login. Nothing else can set or clear it, `app_tenant` included. The staff screen and the owner card show "Invited" (with when, in the restaurant's timezone) or "Joined".

### Platform admin and onboarding
- Admin screen: create a restaurant (name, public address, timezone, currency mode), then create its first staff record, who is its owner (S-26), who is emailed an invite *(proposed, S-42)*. Each restaurant's card lists its owners as Invited or Joined, with "Send invite" or "Send invite again" until they join.
- *(Proposed, #117)* The new-restaurant form and the CSV share one set of rules and defaults: the same validation, the same wording ("public address", not "slug", in the form and in every error; the CSV column is still `slug`), `usd_primary` as the preselected currency mode, and `Africa/Harare` as the preselected timezone, which is chosen from a list of timezones, not typed. A public address made from a name drops apostrophes instead of splitting on them (Mama's Kitchen is `mamas-kitchen`). A refusal appears under the field it is about, which takes focus.
- *(Proposed, #117)* The restaurant list can be searched (name, public address, owner name or email) and each card collapsed: its summary (name, public address, timezone, currency, "n of 7 set up", Enter restaurant) always shows, and its owner, bookings and checklist open on demand. Each checklist item links to the page where it is dealt with (Menu, Tables or Booking settings), entering the restaurant on the way: the link posts to the enter route with a `next` page, which is followed only if it is one the staff rail lists.
- *(Proposed, S-43)* The admin can also create restaurants with their first owners from a CSV on `/admin` (`restaurant_name`, `slug` blank to make it from the name, `timezone` blank for Africa/Harare, `currency_mode` blank for `usd_primary`, `owner_email`, `owner_name`), with a preview first. Each row goes through the same `platform_*` functions as the single forms (S-28), and each owner is invited as per S-42. A slug in use is skipped; a restaurant whose owner's email turns out to be taken is still created, and the admin adds the owner from its card.
- The admin screen also shows each restaurant's booking success metrics (spec 04) without entering it. This is a cross-tenant read, through `platform_list_booking_metrics`, and it isn't audited, like other reads *(proposed, S-34)*.
- "Enter restaurant" switches the admin into that tenant's staff UI, with a persistent banner reading "Acting as admin in {restaurant}". *(Proposed, #117)* The same banner, with Leave restaurant and a way back into the restaurant, shows on `/admin` while the session is inside one. Going back to a staff page after leaving sends the admin to `/admin` instead of showing a 403; data calls still get the 403.
- A restaurant can be entered before it has an owner. Its first staff record is still its owner (S-26), so until there is one the staff screen adds only an owner *(proposed, #117:* and its Add form preselects Owner*)*.
- Entering a restaurant for the first time creates a shadow `staff` row (`kind = platform_admin`, `role = owner`, which can't log in) so the admin's actions satisfy the `→ staff` foreign keys (spec 00). There is one per restaurant, however many first entries race, and Postgres enforces that and its shape, including that the row is always active *(proposed)* (S-28). The shadow row passes owner permission checks but is excluded from the soft-limit count and the last-owner rule (S-26), and no staff screen or route shows it.
- The entered restaurant is held against the admin's session in Postgres, never in anything the browser can edit. Leaving, signing out or the session ending drops the admin out of the tenant (S-28).
- In development, the dev switcher also offers a platform-admin identity.
- Every admin action inside a tenant is written to `audit_log` with `actor_type = platform_admin`, including writes that aren't on the audit list below when staff make them, and so is each entry and leaving. Going straight to another restaurant and signing out inside one both count as leaving. A session expiring on its own isn't audited, because no one acted, and reads aren't audited *(proposed)* (S-28).
- Onboarding checklist per restaurant, shown to the platform admin only on `/admin`, never to owners or staff (S-33): menu entered, photos, exchange rate set, tables added, QR codes printed, booking hours set, and booking enabled. Every item except "QR codes printed" is derived from the restaurant's data. "QR codes printed" is a manual tick that persists.
  - *(proposed)* The derivations are: a live menu item; a live item with a photo; any exchange rate; a live table; any service period; `booking_settings.enabled`. Each tick or untick is audited, and a repeat tick isn't.
  - *(proposed)* The derivation ignores `currency_mode`: "exchange rate set" is true once any rate row exists. Nothing stops a `usd_only` owner saving a rate (`setExchangeRate`, `POST /api/menu/exchange-rate` and the rate form have no currency-mode check), and a restaurant switched from `both` keeps its rates. So a `usd_only` restaurant that has never saved a rate, which it doesn't need, stays undone and has to enter one to finish its checklist. The right rule for that case is still to be decided.

### Restaurant settings and staff management (owner only)
- Restaurant settings: name, `contact_phone`, Wi-Fi details, `currency_mode`, timezone.
  - *(proposed, #118)* A local contact number such as 0771234567 is saved as E.164 with the default country code +263: ten digits (nine for some landlines) starting 0, nine without the 0, or 263 and nine digits. A leading 00 counts as +, and a (0) after the country code is dropped. Any other number without its + is refused. A Wi-Fi password needs a Wi-Fi name and is refused without one. A refusal shows by the field it is about, a save is confirmed beside Save, and the confirmation mentions online booking only when that save switched it off. Following a link or closing the tab with unsaved edits asks first. Back and Forward don't ask: the edits are kept for when the owner comes back, while the app still holds the screen (Next.js keeps the last few).
- Staff management: list staff, add a staff member or owner, deactivate, reactivate, change role, and edit an email before its first sign-in (S-46). Show the soft-limit notice when adding a second owner; don't block. *(Proposed, #91)* Changing a role and deactivating each ask first in an in-page dialog; on your own row it says you will lose access (or be unable to sign in). Only one refusal shows on the page at a time.
- *(Decided, S-46, #90)* A deactivated person's row offers **Reactivate**, owner only and audited (`staff.reactivate`), under the same rules as adding: while the restaurant has no active owner only an owner can come back, and reactivating a second owner shows the soft-limit notice without blocking, *(proposed)* in its dialog. Adding a deactivated person's email again is still a 409, which says to reactivate them instead; *(proposed)* a CSV row with that email says the same. The deactivate dialog says the person is signed out at once and can be reactivated later from this page.
- *(Decided, S-46, #90)* An owner can edit a staff member's email **only while that person has never signed in** (`first_signed_in_at` is null), active or deactivated; once they have, the email can't change, which Postgres holds. A changed email doesn't send an invite by itself: the owner sends one *(proposed)*.
- *(proposed, S-42)* Adding someone emails them an invite. The list shows each active person as Invited (with when) or Joined, and offers "Send invite again" until they sign in.
- *(Proposed, S-43)* Staff can also be added from a CSV (`email`, `name`, `role`, blank role is staff), with the same preview and confirm as the menu import (spec 02). Each person goes through the single add, one at a time, so is audited and invited as per S-42. An email already on the staff or earlier in the file is skipped and reported, never duplicated; one another restaurant has shows on import. With no owner yet, an owner row must come before any staff row. *(Proposed, #114)* The preview shows the same soft-limit notice as the Add form when the file would give the restaurant a second owner login; it does not block.

### Audit log
Write an entry for: exchange rate changes, staff created, deactivated, reactivated (`staff.reactivate`, S-46) or role-changed, QR regeneration, booking cancellations and moves by staff, and (phase 6) force-close, void, reject an order (S-36) and reopen.
- *(proposed, S-40)* every order item status change, kitchen moves and mark delivered (`order_item.status`, from and to)
- *(proposed, #73)* a void as `order_item.void` per voided item (its order, the status it left and the reason), and a reject as `order.reject` (the reason and the items it voided) besides each item's `order_item.void`. An entered platform admin is recorded as one (S-29); the item's `voided_by` is their shadow staff row.
- *(proposed, #74)* force-close as `session.force_close` on the session (the reason and the items it voided), besides each item's `order_item.void`. Clear table isn't on the list, so a staff member's isn't audited; an entered platform admin's is, as `session.clear`, like every admin write (S-28).
- *(proposed, #77)* dismissing a table's "Call a waiter" (`session.waiter_dismiss`, on the session), only when a call was pending; a dismissal with nothing pending writes no entry.
- *(proposed, #76)* reopen as `session.reopen` on the session (when it had closed and how), for owner and staff alike; a refused reopen writes no entry.
- *(proposed, S-46)* an email edit isn't on the list, so a staff member's isn't audited; an entered platform admin's is, as `staff.email_change` (no addresses), like every admin write (S-28).
- *(proposed, S-42)* "Send invite again", as `staff.invite_resend` on the person, by whoever asked. The first invite goes with `staff.create` and isn't recorded again.
- *(proposed, S-43)* a menu or tables import, once per import (`menu.import`, `table.import`, with the counts), for owners as well as an entered admin. A staff import is audited per person as `staff.create`.
- *(proposed, #75)* idle expiry isn't on the list and isn't audited: no one acted, and the session's `close_reason = idle_expiry` with `closed_by` null records it.

## Stack (decided, D-07)
- Next.js App Router, TypeScript, Tailwind, shadcn/ui, deployed on Vercel
- Neon Postgres with Drizzle ORM, over Neon's WebSocket `Pool` driver (interactive transactions for `set_config` and `SAVEPOINT`s). Drizzle supports partial indexes and raw SQL for the exclusion constraint and triggers.
- Cloudflare R2 for photos, on a custom domain, behind an `uploadImage` / `deleteImage` / `getUrl` interface
- Better Auth for staff sessions, with two separate session types for staff and platform admin. Implemented last (S-25).
- One exception: the public menu page is a Route Handler with no React, Tailwind or shadcn/ui (S-32). *(Proposed, for Kudzai to confirm: S-32 in detail.)* A guest's manage page `/b/{manage_token}` is a second one, built the same way.

The audit log has no viewer in v1. It is database-only.

## Out of scope (v1)
- Per-staff roles and permissions
- Customer accounts and login
- Self-serve restaurant sign-up. Kudzai creates every tenant himself.

## Acceptance
- [ ] A staff member from restaurant A gets a 404 or 403 on every resource belonging to restaurant B (automated test).
- [ ] A staff-role context gets a 403 on every owner-only route (automated test).
  - The 403 is the HTTP status on route handlers. An owner-only page streams, so it answers 200 with a refusal, no data and `noindex` (S-30).
- [ ] The last active owner of a restaurant can't be deactivated or demoted (database test).
- [ ] The app refuses to start in production with `DEV_AUTH_BYPASS` set (automated test).
- [ ] The platform admin can create a restaurant, create a staff login, and enter the restaurant, and an audit entry is written.
- [ ] Deactivating a staff member logs them out on their next request.
- [ ] *(S-46)* An owner can reactivate a deactivated person, audited, and can edit an email only before its first sign-in, which the database enforces (automated tests).
- [ ] *(proposed, S-42)* A new owner or staff member is emailed an invite; a failed email keeps the account and can be sent again, at most 3 times an hour per person; the list shows Invited or Joined, and only sign-in can mark someone joined (automated tests).
