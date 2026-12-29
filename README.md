# Financial Trading System Simulator

Node server (`server.js`) plus two pages: `/` is the team terminal, `/admin` is the facilitator console.

## Run

```
npm ci --omit=dev      # installs argon2, used to hash the admin passcode
node server.js
```

On Render the `render.yaml` build command does the install. If your Render service was created by hand in the dashboard, set its Build Command to `npm ci --omit=dev` too.

## Admin passcode

Only an argon2id hash of the admin passcode is ever kept.

| Env var | What it does |
|---|---|
| `ADMIN_PASS_HASH` | **Preferred.** An argon2id hash of your passcode. The plaintext never reaches the host. |
| `ADMIN_PASS` | Still works. The plaintext is hashed with argon2id at boot and dropped from memory. |
| neither / a weak value | A random passcode is generated at boot and printed once to the server log. |

Make a hash (input is hidden, nothing is saved):

```
node scripts/hash-password.js
```

Paste the printed `$argon2id$...` line into `ADMIN_PASS_HASH` in the Render dashboard (Environment tab), then remove `ADMIN_PASS`. In a shell or Docker, wrap it in single quotes because it contains `$`.

The console sends the passcode once; the server answers with a session token that the console keeps for the tab (12 h idle timeout, cleared on server restart).

## Security behaviour

- Roles are enforced on the server: admin routes (`/api/admin`, `/api/backup`, `/api/restore`, `/api/export`) need the admin passcode or session; every team action needs that person's own seat token on that team, and what a seat may do follows its desk role.
- Seat tokens and the admin token travel in headers (`X-Seat-Token`, `X-Admin-Token`), never in URLs. Credentials in a query string are ignored.
- Team passcodes are short join codes the facilitator reads out, so they are kept readable for the admin only; guessing them is rate limited per IP and per team.
- Rate limits (in memory, single instance), answered with `429` and `Retry-After`:
  - admin passcode: 10 wrong tries per IP per minute, then a lockout that doubles up to 15 min;
  - team passcode: 30 wrong tries per IP per minute (lockout up to 10 min), and 60 per team per minute;
  - every request: `RATE_LIMIT_IP_PER_10S` per IP (default 3000, high because a whole room may share one IP);
  - per seat: `RATE_LIMIT_SEAT_PER_10S` (default 60).
- `X-Forwarded-For` is trusted only behind the host's proxy: on by default on Render, otherwise set `TRUST_PROXY=1` (or `0` to turn it off).
- Request bodies are capped (128 KB; a restore upload up to 25 MB from a signed-in admin session).
- Player text is escaped before it is shown, and the CSV export neutralises cells that a spreadsheet would run as a formula.

## Tests

```
node --test test/*.test.js
```
