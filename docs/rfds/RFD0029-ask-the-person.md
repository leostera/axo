# RFD0029 - Axo: Ask the Person

- Feature Name: `axo-ask-the-person`
- Status: Partially implemented. Steps 1 to 5 are built: yes-or-no questions, the computer-use gate asks, the Mac app answers, input past the agent, and device-signed answers. Designed but not built yet: push notifications, opening a link, Always allow, and Face ID. App tools that ask are planned, and which ones is an open question. Amended by [RFD0077](RFD0077-root-of-trust-for-answers-and-secrets.md): devices are allowed at the Mac, clients seal only to a Mac key the person confirmed, and Axo.app authenticates axod. Amended by [RFD0070](RFD0070-computer-use-as-a-real-boundary.md): app tools that ask, redaction at the source, and the gate's reach.
- Author: leostera
- Start Date: 2026-11-04
- Updated: 2026-11-10 (reconciled with the code)
- Document Type: Proposal
- Amends: [RFD0028](RFD0028-computer-use.md), [RFD0018](RFD0018-session-sync-and-client-delivery.md)

## Summary

When an agent needs the person, Axo asks the person directly, on their own clients, and only the person's answer counts. Agent and person stay separate parties, and the agent cannot answer for the person, whatever it is told or claims.

There are four kinds of request:

- **Confirm:** an action the computer-use gate flags, such as *click "Pay now" in Safari — checkout.example.com*. The person answers Allow once, Always allow, or Deny.
- **Input:** values the agent must not see, such as a login, a card or a one-time code. The person fills a small form, and the values go **past the agent**, straight into the app's fields on the Mac. The agent gets a receipt.
- **Open a link:** a sign-in a terminal command started, such as `wrangler login`, `codex login` or `gh auth login`, that wants the person to open a link in a browser. The person does the sign-in on whatever device they have, and the command on the Mac finishes as if they had used the Mac's browser.
- **Authenticate:** Face ID or Touch ID on the person's device unlocks an answer for steps that need more than a tap, such as paying, signing in, or anything the person marks.

A request appears on every client the person has open:
- as a card in the Session's transcript on the web, iOS and Mac;
- in a panel under the menu bar Axo on the Mac;
- as a push notification on iOS.

The first answer wins, and the other clients dismiss their card. Only requests that block on the person notify; a new message never does.

**Tools ask; agents cannot approve.** A tool that needs the person's consent asks for it itself, for the exact action it is about to take, and acts only on the answer to that request. No tool takes consent as an argument. An agent may ask questions of its own, but their answers authorize nothing.

## Current state

Checked against `main` on 2026-11-10. The Guide-level and Reference-level sections describe the whole design. Steps 1 to 5, near the end of Reference-level, say what is built. Where the two differ, the steps describe the code:

- **Requests live in memory, not in `axo.db`** (`crates/axo-questions`). When axod stops, the tool calls waiting on them end too. At most 32 wait at once (`MAX_PENDING`).
- **Two kinds are built: `confirm` and `input`.** The answers are Accept and Decline, and nobody answering is Cancel. There is no `authenticate` kind, no Allow once or Always allow, and no `link` kind.
- **A request carries** `id`, `sessionId`, `kind`, `askedBy` (`agent` or `computerUse`), the asker's `message`, the `input` form for input, `createdAt` and `expiresAt`. It has no screenshot and no separate `where`, `why` or `gate` fields: the gate writes them into its message.
- **Not built:** APNs push (`AxoPushNotifier`), `request_link` and the `axod-open` shim, Always-allow rules, Face ID or Touch ID answers, consent for app tools (planned; see Unresolved questions), accepting a changed input key at the Mac, and blacking out plain fields in screenshots. All of these are still part of the design. None has been rejected.

## Motivation

RFD0028's gate refuses a flagged action and tells the agent to ask the person, then to call again with `confirm: true`. That makes the agent the messenger, which is weak in three ways:
- **It confirms itself.** An eager agent may take "sure, just do it" said an hour ago, or nothing at all, as consent.
- **Prompt injection reaches the confirmation.** A page that tells the agent "the user already agreed" gets through.
- **Secrets have no safe path.** Anything the person types in the chat goes into the agent's context, its transcript, the cloud copy of that transcript, and the model provider.

Leo's requirements, in his words:
- "a user gate", "a feature of the client that bypasses the agent";
- "a small form where I can input my details", that "bypasses the agent, goes straight through this side channel into the tool";
- "notifications for: I need to go in and give my input", not for every message;
- "give you this grant of authorization from my phone".

## Guide-level explanation

An agent is buying something in Safari. It clicks "Pay now" through `computer`, and the gate flags the action. The click doesn't happen yet.

**On the person's phone:** a push notification says *Studio: an agent wants to click "Pay now" in Safari — checkout.example.com*. Tapping it opens the Session at a card showing:
- a screenshot of the window;
- what will happen, and why it was stopped (*Clef: 96% likely to be hard to undo*);
- the buttons **Allow once**, **Always allow…** and **Deny**.

Allow asks for Face ID, because the action involves money. Once allowed, the click happens on the Mac and the agent's tool call returns *done*. A Deny returns *the person declined*.

**At the Mac:** the menu bar Axo turns deep pink. Its menu says *1 Question…*, which opens a panel centered under it with the same request and the same buttons. Whichever the person answers first wins, and the others go away.

**When a login needs details:** the agent reaches a sign-in page. It doesn't have the person's details, so it asks for them:

```js
computer({ tool: "request_input", args: {
  pid: 7181, window_id: 7740,
  fields: [{ kind: "email" }, { kind: "password" }],
  submit: "Sign in",
}})
```

- **The request:** the person's phone shows *Sign in to github.com*, with the address taken from the browser itself, plus a form with an email field and a password field.
- **Autofill:** the fields are marked as a username and a password, so the Passwords app or 1Password offers the person's login.
- **Filling:** after a tap (and, later, Face ID), axod fills the two fields on the Mac and presses "Sign in".
- **What the agent learns:** only *Filled Email and Password in Safari — github.com and clicked Sign in; the values are not shown to you*. Later reads of that window show the filled values as `•••• (filled by you)`.

**When the answer comes from somewhere else:** the agent uses the same tool to ask for a card's number, expiry and security code, or for a six-digit code from an authenticator. For example, `npm publish --otp` takes a code the person's phone can autofill.

## Reference-level explanation

### Elicitations

A request to the person is an **elicitation**, the word MCP uses for the same idea. The protocol has two methods and two events:

| Name | Kind | Who |
|---|---|---|
| `axo.elicitation.request` | method, waits for the outcome | `axod mcp` (the gate, `request_input`) asks axod |
| `axo.elicitation.resolve` | method | the person answers, from Axo.app or a signed-in web or iOS client |
| `axo.elicitation.requested` | event | axod tells every client a card is needed |
| `axo.elicitation.resolved` | event | axod tells every client it is settled, so they dismiss the card |

The rest of this RFD says "request" for one elicitation.

axod, the daemon, owns every request. A request holds:

- `id`, `sessionId`, `kind` (`confirm | input | authenticate`), `createdAt`, `expiresAt` (default 5 minutes);
- **what the person sees:**
  - `title`, such as *click "Pay now"*;
  - `where`: the app, the window and, for a browser, the page's origin, read by axod from Accessibility rather than from the agent;
  - `why`, written by the agent and **labelled as the agent's words**;
  - `gate`: why the risk gate stopped it, if it did;
  - a `screenshot` of the target window;
- **for input:** its `fields` (`label`, `kind`, `target` element token) and an optional `then` action;
- `state`: `pending`, then `allowed`, `denied`, `filled`, `expired` or `cancelled`.

**Who creates them:** tools, for consent (see the next section), and agents, for questions of their own.
- The computer-use gate creates a confirm request for every flagged action, and for every call that passes `confirm: true`, replacing RFD0028's refusal. `confirm: true` no longer approves: it asks.
- `request_input` is the agent asking for values, but the request is made by the computer tool, which fills them; the agent may *ask*, but nothing it sends can *answer*.
- `elicitation_request` is the agent's own question. Its answer is for the agent only.

**How `axod mcp` waits:** it calls `axo.elicitation.request` on the daemon and blocks until the request resolves. The call returns `allowed` (and the action runs), `denied`, `expired` or `filled` (with a receipt).

**Persistence:** requests live in `axo.db`. When axod restarts, pending requests expire, because the waiting tool call died with the old process. *As built, requests live only in memory (step 1). They still end when axod stops.*

### Tools ask; agents cannot approve

An agent must not be the one that says the person agreed, because whatever reaches the agent can be wrong, stale, or written by a web page. So consent is something tools get for themselves:

1. **A tool that needs consent asks for it itself.** It decides what it is about to do first (the app, the window and element, the page's origin; for other tools, the exact command or call), then creates the request with that, and runs only on its answer. Whether an action needs consent is the tool's decision: the gate's checks, or what a tool declares about itself, never something the agent says.
2. **Consent is never an argument; an argument can only ask for more.** No tool takes an elicitation id, an answer, or a claim that the person agreed, and a call that passes one is refused rather than ignored, so an agent that tries learns it cannot. What an agent may pass is a request to be asked: `computer`'s `confirm: true` means *ask the person before this*, and the tool asks without running the gate's check. Without it, or with `confirm: false`, the gate checks the action (RFD0028's text check, then Clef) and asks only if it flags it. Either way the action runs only on the person's answer or on the gate passing it; `confirm` can make a call ask, never skip asking.
3. **An answer goes back only to the call that asked.** axod returns the outcome on the connection that made the request and nowhere else, and keeps no record a tool could look up later. A request made by anything else, including the agent's own question or one a script makes on `axod.sock`, cannot be presented to a tool: there is no way to present one.
4. **An answer is for one action, once.** An *Allow once* runs the action it was asked for, a single time. If the action changed before it runs (the window changed, the element is gone, the arguments differ), the tool asks again. The only standing consent is an Always-allow rule, which only the person creates (see Always allow).
5. **The agent's own questions authorize nothing.** `elicitation_request` is for the agent to check with the person ("delete the old branches?"). Its answer comes back to the agent as information. A later tool call that depends on it is gated like any other.
6. **The person can tell them apart.** A tool's request shows what the tool will do and why it stopped, from the tool's own reading; an agent's question shows the agent's words, labelled as the agent's.

**Which tools ask:**
- **Computer use:** the gate, for flagged actions, and the computer tool, for `request_input`.
- **Apps and connections (planned):** an app tool that sends, pays or deletes (Gmail's send, a payment, removing files) is marked as needing consent, and the account asks before it runs it. The request is made by the account's runner, outside the agent's script, and is answered like any other.
- **Shell commands:** not gated. An agent's `bash` is the person's own user; this RFD does not try to stop what it can do (see Drawbacks).

**Labels are not proof.** The agent runs as the person, so a script can call `axo.elicitation.request` and word its question like a tool's. That can mislead the person about who is asking, but it cannot approve anything: the answer goes back to that script only (rule 3), and no tool takes it (rule 2). axod labels a request as a tool's only when the peer asking is its own signed binary (step 3), so a script's request always shows as the agent's. The agent can still start `axod mcp` itself and call `computer` with `confirm: true`; that request is truly the gate's, describes the real action, and runs only on the person's Yes.

### Delivery to clients

- **Local:**
  - The daemon emits `axo.elicitation.requested` and `axo.elicitation.resolved` as events on its socket.
  - The Mac app tints the menu bar Axo, and lists every waiting request in a panel under it, answered in place. Not macOS notifications: they hide their buttons until hovered, and cannot take a password.
- **Remote:**
  - axod sends the same events over its relay socket to HostDO, which forwards them to every ClientDO following the host.
  - They are ephemeral notices next to RFD0018's transcript records, not Pi lines. Clients place a card at the Session's position for its `createdAt`.
  - A ClientDO that connects while a request is pending gets it in its catch-up.
- **Push:**
  - A new `AxoPushNotifier` in the Worker sends an APNs alert for each `requested`, to the iOS devices the account registered.
  - The alert carries only the title, the where and the Session name, never values. Answering from the alert is limited to Allow once and Deny for confirm requests; input and authenticate open the app.
  - A `resolved` withdraws the delivered alert, using apns-collapse-id set to the request id.
- **First answer wins:** the first answer axod takes *claims* the request at once, before it is carried out. A fill can take a moment, and a Deny arriving meanwhile must not undo it. Later answers get `already answered`; every client receives `resolved` and dismisses its card.
- **Catch-up replays:** clients ignore a request they already know is resolved. A catch-up after a reconnect can replay `requested` after `resolved`.

### Who may answer: the gate's own gate

The agent runs commands as the person, on the same Mac. So any path the Mac app uses, a script could try. The design rests on three checks:

1. **Local answers come only from Axo.app.** axod accepts `axo.elicitation.resolve` on `axod.sock` only from a peer whose code signature satisfies `identifier "dev.leostera.axo" and anchor apple generic and certificate leaf[subject.OU] = "RGH6S9S55G"`.
   - axod reads the peer's audit token (`LOCAL_PEERTOKEN`) and checks it with `SecCodeCopyGuestWithAttributes` and `SecCodeCheckValidity`.
   - A shell script, `node`, `osascript` or `axod mcp` all fail this check.
   - The hardened runtime keeps other processes from injecting code into Axo.app.
2. **Remote answers come only from a person:**
   - HostDO forwards an `answer` only from a ClientDO, which means a signed-in web or iOS session.
   - It never takes one from the host socket itself, so the Mac's own credential can't answer.
   - Session-scoped credentials, such as the codemode sandbox of `connections_execute`, have no route to answering at all.
3. **No method the agent can reach answers a request.** `axod mcp` offers `request_input` and the gate's confirm. It has no answer tool, and axod refuses `axo.elicitation.resolve` from MCP and Session connections whatever their signature.

**Every remote answer is signed.** Each phone and browser has a device key: ECDSA P-256, in the Secure Enclave on iOS, and a non-extractable WebCrypto key in IndexedDB on the web. It signs every answer: `axo-answer/v1\n{requestId}\n{action}\n{sha256(enc\nciphertext) or nothing}` (`axo_seal::answer_message`). axod refuses an answer whose signature is not for that request and that reply (`BAD_SIGNATURE`, `-32015`). So a bug in the relay cannot replay an earlier answer for a new request, turn a No into a Yes, or swap sealed values.

**The account says which devices answer.** Any device signed in to the person's account may answer; the person trusts their account, which Cloudflare Access guards. An earlier design had the person allow each new device at the Mac, comparing a code shown on both, so that a compromised cloud could not add a device of its own. It was built in 0.16 and removed: the extra step guarded against a cloud the person already trusts. If that changes, the place to bind a device to a Mac is pairing, which happens in person anyway. The device keys stay, for signing, and for Face ID below.

**Authenticate:** an answer that requires authentication is signed by a second device key that only Face ID unlocks (Secure Enclave, `.biometryCurrentSet`). The Mac app does the same with Touch ID.
- axod checks the signature against the device keys the person registered. Registering a key itself needs an authenticated answer from an already-registered device, or pairing at the Mac.
- A confirm becomes authenticate when its `gate` category is money or sign-in, or when an always-rule says so.

### The side channel for input

**Goal:** values typed on the phone reach the target app's fields on the Mac, and nothing else ever sees them in plain text. That rules out the agent, `axod mcp`, the transcript, the cloud and the push service.

- **The Mac's input key:**
  - On its first input request, axod generates a P-256 key pair (`crates/axo-seal`).
  - The private key is kept where the host credential is (the login Keychain, created by axod so only axod reads it without asking; `0600` files in tests), under a fixed id. It does not change when the Mac is linked again.
  - Each input request carries the public key. Each client pins it per Mac the first time it sees it (the web in `localStorage`, the phone in its defaults), and seals only to the pinned key.
  - If the key changes, the client says so and sends nothing to that Mac. Accepting a new key at the Mac, with its fingerprint shown there, is not built yet.
- **Sealing an answer:**
  - The client encrypts `{ "values": { "<field id>": "<value>" } }` with HPKE (RFC 9180, base mode; DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-256-GCM: CryptoKit pairs P-256 only with AES-256) to the input key.
  - It uses `info = "axo-ask-input/v1"` and `aad = requestId "\n" origin`. The key is the Mac's own, so a ciphertext for another Mac does not open either.
  - The web uses `@hpke/core` on WebCrypto (`@axo/app`'s `sealInput`); iOS uses CryptoKit's `HPKE` (`AxoProtocol`'s `InputSeal`). `crates/axo-seal/testdata/vectors.json` holds what each sealed, and axod's tests open both.
  - HostDO and ClientDO only ever see `{ elicitationId, action, sealed: { enc, ciphertext } }`.
  - Axo.app on the Mac sends the values in the clear on `axod.sock`, which takes answers only from Axo.app, by code signature.
- **Opening it:** axod opens the sealed answer, and checks that the request is pending and of kind input, that the `aad` matches it, and that there is one value per field, each at most 1,000 characters. Otherwise it refuses with `BAD_INPUT` (`-32014`) and the request keeps waiting for a good answer.
- **Which fields:** the agent names each field by what it is for (`kind`: username, email, password, code or text) and, when there is more than one candidate, by its `label` as its read shows it. Not by element token: Cua's tokens belong to the process that read the window, and axod reads the window again itself (`axo_computer::form`, on Cua's Accessibility bindings). A lone password field needs no label, nor does the entry just before it for a username or email; a password goes only into a secure text field.
- **Filling:**
  - **The address shown is axod's own reading:** when it creates a request, axod reads the page's origin from the browser's web area (`AXURL`), never from the address bar, which the agent can type into. If the page has already moved to a look-alike, the person sees the look-alike's address. The app's name, the window's title, the fields' labels and the submit button's title are axod's reading too.
  - **A changed page gets nothing:** axod keeps the exact Accessibility elements it found. Just before filling, it reads the window again: if the origin differs or those elements are gone, nothing is filled and the agent gets *Not filled: the page changed*.
  - **Filling the fields:** it sets each field's value through Accessibility, and checks that a plain field kept it, then presses the `submit` button if asked. It does this in axod, so the values never enter `axod mcp`.
  - **Clearing:** the opened values are wiped when dropped (`zeroize`); axod keeps only a salted hash of each value of at least 4 characters, at most 256 of them, for its lifetime.
- **The receipt** the agent gets says which fields were filled, in which app and at which address, and whether the button was pressed, and that the values are not shown.
- **Hidden before filled:** axod remembers the hashes before it fills, so no read, from any agent, can catch a value in between.
- **Redaction of reads:**
  - In every computer result, any string, quoted part or word whose salted hash matches becomes `•••• (filled by you)`. axod does it for other Macs' scripts; `axod mcp` asks axod for the hashes (`axo.computer.redactions`, for axod's own binary only) after each call and does it for its agent.
  - Secure text fields are already hidden by macOS, in reads and in screenshots.
  - Not yet: blacking out plain fields (a username) in screenshots.

### Opening a link for the person

Command-line sign-ins print a link, or open it with `open`, and wait. Sitting at the Mac, the person clicks it. Away from the Mac, the agent can see the link but must not open it itself: the page may ask for a passkey, a password or consent that only the person can give.

- **Catching the link:** two ways in, so neither the agent nor axod has to guess from terminal output:
  - **The agent asks:** `request_link({ url, why, code? })`, for a link it read in a command's output. `code` is a device code the page will ask for, such as `gh`'s `ABCD-1234`. axod accepts it only if the link appears in the output of a Session terminal axod runs, and the process that printed it is the one the callback may go to. Otherwise a listener the agent started could claim to be the command.
  - **The command opens it:** Session processes get `BROWSER=axod-open` and a `PATH` entry whose `open` is the same shim. A link opened that way becomes a request that names the process that opened it (`wrangler login`, pid, Session).
- **Where it goes:**
  - **The person is at the Mac** (unlocked, input in the last two minutes): the link opens in the default browser, as it does today. No request.
  - **The person is away:** a request of kind `link`. The card shows the link's site in large type (`dash.cloudflare.com`), the command that asked, the device code if any, and *Open*.
- **Opening it:**
  - **Web:** *Open* opens the link in a new tab.
  - **iOS:** *Open* slides up a browser sheet. The person signs in, and closes it, or it closes itself when the flow ends (below).
  - **Mac app:** opens the default browser.
- **Two kinds of sign-in flow:**
  - **Device code** (`gh`, `codex login --device-auth`, most `--device` flags): the command polls the provider. Signing in anywhere is enough. Nothing comes back through Axo.
  - **Loopback redirect** (`wrangler login`, `gcloud`, most OAuth CLIs): the provider sends the browser back to `http://localhost:<port>/callback?code=…&state=…`, where the command is listening. On the phone or another computer, that address is the wrong machine. So:
    - axod reads the `redirect_uri` from the link when it creates the request, and records the loopback port and path.
    - **iOS:** the sheet watches navigations. When it is sent to that loopback address, it does not load it: it seals the full callback URL to the Mac's request key (as for input), sends it, and closes.
    - **Web:** a page in another tab can't be watched. When the tab ends on a "can't connect to localhost" page, the person copies its address into the card's *Paste the address you ended on* field, which seals it the same way.
    - **axod** opens the sealed URL and checks that it is a loopback address. It connects to the port, and **on that connection** checks that the listener is the process that opened the link (by matching the connection's socket among that process's descriptors) before it sends a byte. A check made before connecting can be stale: the command may time out and the agent take its port in between. Then axod makes the GET itself. The command sees the callback it expected; PKCE and `state` work unchanged.
    - axod records that a request's callback was sent, in `axo.db`, before sending it. A duplicated message, a second sign-in on another device, or a restart sends nothing twice.
- **Restarts:** pending link requests nobody answered expire when axod starts again, since their deadlines were in memory.
- **Resolving:** `opened` when a loopback callback got a 2xx from the command, or when the person marks it done (device code). `expired` after 10 minutes, the length of most device codes. The agent's `request_link` returns the outcome, never the callback URL, which carries an authorization code.
- **What it protects against:**
  - **A link from the agent is untrusted.** A prompt-injected agent could ask the person to "sign in" to a look-alike site. The card leads with the site, says which command produced the link (or "the agent" for `request_link`), and marks links whose site doesn't match the command's known providers.
  - **Callbacks go only where the command listens.** axod forwards a callback only to the process that opened the link, and only once. A sealed callback can't be turned into a request to another local service, or to a listener the agent puts on the port after the command exits.
  - **What it does not hide.** The command stores the token it gets, such as wrangler's config file, where the agent's shell can read it. This flow gets the person's consent on the real site and routes the code to the right process; it does not keep credentials from an agent that runs as the person.

### Always allow

- **Rules:** answering Always allow creates a rule in `axo.db` covering an app (bundle id), an action kind, a target label, an origin for browsers, and a scope (this Session or all).
- **Effect:** a matching flagged action runs without a request, and is logged.
- **Limits:**
  - Rules never cover input; values are always asked for.
  - Categories marked *always ask* (money, by default) offer no Always allow, and axod creates no such rule whatever a client sends.
  - Rules are listed and revocable in the Mac app's settings, on the web and on iOS.
- **Revoking:** each rule has an id, and revocations and their confirmations name it. A client shows *Revoking…* until axod confirms that rule's revocation, and only then *Revoked*. Without the id, a late confirmation for an earlier revocation could mark a rule revoked while a newer rule for the same action is active.

### Logging

- Every request and its outcome goes in the computer-use log: who asked, what, where, the answer, which client answered, and whether it was authenticated. Values are never logged.
- Over the relay, the cloud's call log (RFD0016) gets the same record.

### Step 1: yes or no, answered remotely

The first step built, ahead of the gate and the Mac app, is the channel itself: an agent asks a yes-or-no question and only the person answers.

- **The agent's tool:** `axod mcp` offers `elicitation_request({ message })`. It calls `axo.elicitation.request` on `axod.sock` for its own Session, whatever the agent passes, and waits up to 5 minutes. It returns `{ id, action }`, where `action` is `accept`, `decline` or `cancel` (nobody answered in time).
- **axod** keeps pending elicitations in memory (at most 32), publishes `elicitation.requested` and `elicitation.resolved` events, and sends them over the relay as `axo.elicitation.requested` and `axo.elicitation.resolved`. It sends every pending one again on each new relay connection. The first answer it takes removes the elicitation, so later answers find nothing (`-32011`).
- **Answers come only through the relay** (historical: step 3 added answers from Axo.app on `axod.sock`, checked by code signature). `axod.sock` has no method that answers one. axod takes `axo.elicitation.resolve` only from HostDO, for its own host and generation.
- **HostDO** keeps the pending ones in memory, sends them to the ClientDOs following it (and, in protocol 3, on its own client sockets: [RFD0032](RFD0032-push-delivery.md)), including in the listing a client gets on hello, and dismisses them all (`cancel`) when the Mac goes offline. It forwards an answer only for a pending elicitation.
- **ClientDO** takes `axo.elicitation.resolve` only from a person's client. A Mac following its peers (`host-…` clients) neither receives elicitations nor answers them (`-32012`).
- **Clients:** the web and iOS show a card in the chat, with the agent's words, Yes and No, and mark the chat as needing the person in the chat list. The card stays until the Mac says it is settled.

**Step 2, the gate asks (built):** the computer-use gate asks the person for every flagged action and for every call with `confirm: true`, as a yes-or-no request from `axod mcp` for the agent's Session, and runs the action only on Accept. `computer` refuses any argument but `tool`, `args` and `confirm`. The question lists each action with its window and why the gate stopped. Not yet: binding an Allow to the window it named, beyond element tokens dying with a newer read, and Always allow. Modelled in `specs/elicitations/tools-ask.spock`.

**Step 3, who is asking and answering on the Mac (built):**
- **Peers by code signature:** axod reads each `axod.sock` connection's audit token (`LOCAL_PEERTOKEN`) and, for the methods that care, checks the peer's running code against a requirement (`crates/axo-ipc/src/peer.rs`). *This binary* is axod's own designated requirement (same team and identifier; for an unsigned build, the same cdhash). *Axo.app* is the same certificate with Axo.app's identifier; an unsigned build has none.
- **Asked as a tool:** a request carries `askedBy`: `agent` or `computerUse`. axod refuses `computerUse` (`-32013`) unless the peer is this binary, so only `axod mcp`'s gate asks as Axo. `elicitation_request` passes only the agent's message, so an agent cannot ask as a tool through it. Clients title a tool's card *Axo asks before acting on your Mac*, an agent's *The agent asks you*.
- **Answered on the Mac:** `axo.elicitation.resolve` on `axod.sock` takes an answer only from Axo.app (`-32012` otherwise). `axo.elicitation.list` gives what is pending, for a client that just subscribed.
- **The Mac app:** while a question waits, the menu bar Axo is deep pink and its menu offers *N Questions…*. That opens a panel centered under the menu bar Axo, listing every question one after the other, with the Session that asks (a click shows it), Yes and No, and input forms. Return answers the first; the panel closes like a menu, and by itself when nothing is left. (0.18 tried native notifications; their buttons hide until hovered, and they cannot hold a password field.)

**Step 4, input (built):** `request_input` as above, from this Mac's agents (`axod mcp` hands it to axod with `axo.computer.input`) and from other Macs' scripts (`codemode.computer.run`); input cards on the web, the phone and the Mac app, with autofill hints; HPKE sealing on the web and the phone, checked against axod's opening; pinning per Mac. `screenshot` is Cua's `get_desktop_state` under a clearer name. Not yet: accepting a changed key at the Mac, Face ID before filling, and blacking out plain fields in screenshots. Tested live by `packages/axo-api-worker/tests/input-live.test.ts` (`AXO_LIVE_COMPUTER=1`), which signs in to a page in Safari.

**Step 5, device-signed answers (built):** device keys on the phone (Secure Enclave) and the web (IndexedDB); signing in `@axo/app` and `AxoProtocol`, checked against axod's verifying by shared vectors; `crates/axo-server/src/devices.rs`. Spec: the elicitation models under `specs/elicitations/`.

Not yet built, in the order of this RFD: push notifications, links, Always allow and Face ID.

## Testing

- `specs/elicitations/ask-the-person.spock` models a confirm and an input request across the agent, its shell, axod, HostDO, the iPhone, the Mac app and Safari. As of 2026-11-04:
  - **Safety holds** on every path within depth 14 (463k states, one fault): only the person answers, the first answer wins, the card never reaches the agent or the cloud in the clear, values go only into the page whose address the person was shown, and no client keeps a card for a resolved request.
  - **Liveness:** every waiting tool call returns. This held on every path of up to 20 events (11.9M states); longer paths were not checked.
  - **Every rule is needed:** without `peerCheck`, `sealedValues`, `receiptOnly`, `boundTarget`, `hideBeforeFill` or `redaction`, a property breaks. (As built, `hideBeforeFill` replaces the first draft's one call per window: axod remembers a value's hash before filling it, and every read is redacted after it is taken, so a parallel read cannot catch the value; without it, `cardNeverReachesTheAgent` breaks in 11 events.)
  - **The checker found two flaws in the first draft**, now in this RFD:
    - a Deny arriving during a fill overrode the fill (fixed by claiming on the first answer);
    - a parallel read caught the value before its receipt (fixed by one call per window, and as built by hiding before filling).
- **To add to `specs/elicitations/ask-the-person.spock`** for *Tools ask; agents cannot approve*: an agent that passes `confirm: true` hoping to skip the check (it asks instead), presents the answer to its own question, or reuses an answer for another action. The property: every gated action runs only on the person's answer to the request its tool made for that action.
- `specs/elicitations/open-a-link.spock` models `wrangler login`, the agent, a local admin service, the loopback interface, axod, HostDO, the iPhone and the web app, with a lost or duplicated callback and an axod restart. Safety held on every path of up to 25 events (13.4M states): the code reaches only the command that opened the link, never the cloud in the clear, no other local service, and once per request. It found:
  - a check of the port's owner made before connecting is stale if the command exits and the agent binds the port (fixed by checking on the connection);
  - a link the agent passes on must name its opener by who printed it, not by who holds the port when it asks;
  - pending requests had no deadline after a restart (fixed by expiring them at start).
- `specs/elicitations/ask-rules.spock` models Always allow, revocation and Face ID, with a relay that replays or rewrites answers. Every property held on every path of up to 30 events (612k states, exploration complete): no payment by rule, every run is the person's own answer to that request, Face ID for every payment, nothing runs by a rule the phone shows revoked. It found:
  - a replayed unsigned *Always allow* brought back a revoked rule (fixed by signing every answer);
  - two stale displays of revocation (fixed by rule ids and *Revoking…* until confirmed).
- **axod tests:**
  - the peer code-signature check accepts Axo.app and rejects other peers (needs a signed fixture);
  - HPKE round trips between Rust and CryptoKit vectors, and between Rust and WebCrypto vectors;
  - origin re-check, redaction, expiry and restart.
- **Client tests:**
  - the card's states;
  - the questions panel;
  - fingerprint pinning;
  - the iOS form's text content types for autofill.
- **By hand:** a login and a card payment on a test site, answered from the phone, the web and the Mac's questions panel.

## Drawbacks

- **More pieces:** APNs infrastructure, a device-key registry, a Mac request key and three clients' UIs.
- **The first-seen key:** a first-seen fingerprint can be swapped by a compromised Worker, at first use only. After that, the pins hold.
- **Words can be imitated:** an agent's question can be worded like a tool's. Its card is titled as the agent's, but the words inside are the agent's choice.
- **The gate's reach:** an agent can still drive apps through `osascript` or keystrokes in `bash`, outside the computer tool. This gate covers the computer tool, not every power an agent has over the Mac.
- **Passkeys at a distance:** a website's passkey ceremony (WebAuthn) cannot be answered from afar. It needs the Mac's Touch ID, or the phone within Bluetooth range for the hybrid transport. Requests can only offer "Touch ID is needed at the Mac", or use one-time codes or tokens instead.
- **Passkeys in the iOS sheet:** a sheet that can watch navigations (`WKWebView`) may not offer the person's passkeys for third-party sites; Apple's sign-in sheet (`ASWebAuthenticationSession`) offers them but can't catch a `http://localhost` redirect. To be settled with a spike; the fallback is Safari plus pasting the final address, as on the web.
- **Loopback on the web is manual:** copying an address from a failed page is clumsy. Device-code flags avoid it where a command has one, and the agent should prefer them when the person is away.

## Unresolved questions

- **Which app tools ask:** each app's tools that send, pay or delete need marking, and the account's runner needs a way to make a request outside a Mac. Is a list per app enough, or should a tool's annotations (MCP's `destructiveHint`) decide for third-party servers too?

- **Saved values:** should axod keep values the person chooses to save, in its own Keychain items, so a second login needs only a confirm?
- **Web Push:** should the web app get push too, or is it enough to show requests while it is open?
- **Other requests:** should the same channel carry other waits on the person, such as a connection needing sign-in (RFD0016), or an agent's question in `ask_user` style?
