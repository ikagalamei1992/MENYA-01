# MENYA

MENYA is a Node.js WhatsApp automation platform starter with a customer portal, weekly M-Pesa subscription flow, and a Baileys worker.

## Services on Render

Deploy using the included `render.yaml` Blueprint:
- `menya-web`: customer portal, API and health endpoint.
- `menya-worker`: WhatsApp sessions and message processing.
- `menya-db`: shared PostgreSQL database.
- `menya-sessions`: persistent worker disk.

## Local setup

1. Install Node.js 20.
2. Copy `.env.example` to `.env` and set `JWT_SECRET`.
3. For local SQLite, install dependencies and migrate:
   ```sh
   npm install
   npm run db:migrate
   ```
4. Run the web service and worker in separate terminals:
   ```sh
   npm run start:web
   npm run start:worker
   ```

For PostgreSQL, set `DATABASE_TYPE=postgres` and `DATABASE_URL`.

## M-Pesa

The Daraja integration is configuration-driven. Set production consumer key/secret, shortcode, passkey, transaction type and the public callback URL in Render. Test in sandbox first. A successful STK callback must match the stored checkout request, expected amount, customer phone and receipt. The worker then confirms the transaction with the Daraja STK Query API before extending the subscription.

The callback endpoint is `/api/payments/mpesa/callback`. Daraja's standard STK callback payload does not provide a cryptographic signature; MENYA therefore stores correlated callbacks and performs a server-to-server STK Query before granting access. Test the complete flow with your approved Daraja configuration before accepting live payments.

## Important limitations of this starter

- This is an initial working foundation, not a production-certified commercial service.
- The worker now restores customer sessions from its persistent disk, serializes session startup per account, handles reconnects, and expires subscriptions. It still needs multi-account load testing and operational monitoring before accepting paying customers.
- The dashboard includes an administrator overview, customer list, payment list, and customer disconnect action. Create the first administrator using `ADMIN_EMAIL` and `ADMIN_PASSWORD` environment variables on the web service. Keep the password private. Changing the environment variable alone does not reset an already-created administrator password.
- Available commands: `.menu`, `.ping`, `.alive`, `.help`, `.owner`, `.groupinfo`, `.admins`, `.tagall`, `.hidetag`, `.kick`, `.promote`, and `.demote`, `.welcome on/off`, `.goodbye on/off`, `.antilink on/off`, and `.antispam on/off`. Group-management commands require the sender to be a group admin; actions that modify members also require MENYA to be a group admin.
- Status events are recorded as metadata in the customer's dashboard. Ordinary status auto-view is opt-in with `AUTO_VIEW_STATUS=true`. MENYA does not copy status media, extract View Once content, or bypass sender privacy controls. Status media archive/download and media conversion are not included in this build.
- Baileys is an unofficial WhatsApp Web library and is subject to WhatsApp protocol changes and account restrictions.
- View Once-specific detection and notifications are not implemented in this build. Extracting or saving View Once media to bypass sender privacy is intentionally excluded.
- The callback endpoint stores a correlated successful callback quickly. The worker checks its amount, phone and receipt, confirms it with Daraja STK Query, and only then extends the subscription. The worker retries reconciliation for callbacks left pending after temporary Daraja failures. Test this end-to-end in the Daraja sandbox and production approval environment before launch.
- The Render Blueprint uses paid-capable service/disk/database plans. Review current Render pricing and plan availability before deploying.
- Only one worker instance should use the session disk. Do not scale the worker horizontally without moving sessions to a shared, properly coordinated storage architecture.

## Security

Never commit `.env`, session files, pairing codes, QR codes or database credentials. WhatsApp auth-state files are sensitive credentials stored on the worker's persistent disk; restrict access to the Render service and never share or download those files. Use Render environment variables and restrict dashboard access. Provide customers clear notice that linking a WhatsApp account grants the bot access to messages and account activity available to the linked device.
