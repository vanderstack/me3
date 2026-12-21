# me3

**me3** is an ultra-lightweight, zero-backend static portal and pluggable Service-Worker bootloader.

Host it anywhere static files can be served (such as GitHub Pages), point it at your own **private GitHub repository** or **custom static host**, and boot a full web OS or application bundle under a local virtual origin (`${BASE}os/`)—complete with SHA-keyed local blob caching and `_headers` support (COOP/COEP/CORP/`Document-Isolation-Policy` for `SharedArrayBuffer`).

- **Zero backend & zero telemetry**: credentials stay strictly in your browser's local IndexedDB and are sent only to your chosen provider.
- **Zero vendor lock-in**: built around a clean `SourceProvider` interface so GitHub is just one adapter alongside generic HTTP hosts (and future Forgejo/Gitea, Tailnet `tb-files`, S3/R2, or local folder adapters).
- **Handles large binaries cleanly**: uses the GitHub Git Blobs API (`Accept: application/vnd.github.raw+json`) up to 100 MB per file—avoiding the `/contents/` API's 1 MB limit—and caches blobs locally by Git SHA in Cache Storage (`me3-blobs-v1`).

---

## Fork Convention (`{owner}/me3-os`) & Quick Unlock Vault

`me3` is designed to be forked and deployed to GitHub Pages with zero manual configuration:

- **Default repository convention**: when hosted on `https://<owner>.github.io/me3/`, the portal automatically defaults to **`<owner>/me3-os`** (overridable at build time via repository variables `ME3_DEFAULT_REPO`, `ME3_DEFAULT_REF`, and `ME3_DEFAULT_ROOT_PATH`).
- **Optional Build-Time Sealed Vault (`vault.enc.json`)**: if you want 1-tap **Quick Unlock** on phones and desktops (with iOS Keychain / Face ID, 1Password, or Bitwarden autofill) without pasting a PAT on every new device, configure two GitHub Actions Secrets on your `me3` repository:
  1. **`ME3_PAT`** — a GitHub **Fine-Grained Personal Access Token** scoped **read-only (`Contents: Read`)** to your private `<owner>/me3-os` repository.
  2. **`ME3_UNLOCK_PASSPHRASE`** — a strong passphrase (**minimum 12 characters**; save it in your password manager / iOS Keychain for Face ID unlock).

When both secrets are present, `.github/workflows/pages.yml` runs `node scripts/seal-vault.mjs --out dist/vault.enc.json`, encrypting your PAT with **WebCrypto PBKDF2-SHA256 (`600,000` iterations) + AES-256-GCM** and AAD-binding the repository metadata (`repo`, `ref`, `rootPath`). When the secrets are **not** configured (such as on a fresh fork), the workflow skips `vault.enc.json` cleanly and pre-fills `<owner>/me3-os` in the manual form.

You can also seal a vault locally for testing:

```sh
ME3_PAT="<read-only-pat>" \
ME3_UNLOCK_PASSPHRASE="<strong-passphrase-12-plus-chars>" \
ME3_DEFAULT_REPO="<owner>/me3-os" \
pnpm seal:vault -- --out dist/vault.enc.json
```

---

## Connecting a Private GitHub Repository Manually

1. Open your deployed `me3` portal (e.g. `https://<user>.github.io/me3/`).
2. Select **Private GitHub Repo** (if Quick Unlock is active, click **Connect another source** to reveal the manual tabs).
3. Enter:
   - **Repository**: pre-filled with `<owner>/me3-os` by default, or enter any `owner/repo` / `https://github.com/owner/repo`
   - **Branch, Tag, or Commit**: e.g. `main`
   - **Subdirectory** *(optional)*: e.g. `dist` if your built bundle lives in a folder
   - **Personal Access Token**: a GitHub **Fine-Grained PAT** scoped to that single repository with **Contents: Read** permission (leave empty for public repos).
4. Click **Connect & Verify**, then **Boot OS**.

Only **1 API request** (`GET /repos/{owner}/{repo}/git/trees/{ref}?recursive=1`) is needed to index the entire bundle, and unchanged assets are served directly from local Cache Storage on subsequent loads with zero GitHub API calls.

---

## Bundle Contract

Any static web app or OS build works out of the box if it contains an `index.html`. Optional files unlock richer behavior:

### `me3.json` (optional manifest)

```json
{
  "version": 1,
  "name": "Nexus OS",
  "entry": "index.html",
  "description": "Personal desktop workspace",
  "versionLabel": "2025.04",
  "capabilities": ["tailnet", "wireguard", "cross-origin-isolated"],
  "adapters": ["tailnet", "wireguard"],
  "defaultNetworkAdapter": "wireguard"
}
```

### `_headers` (optional response headers)

Uses standard Cloudflare/Netlify `_headers` syntax so cross-origin isolation (`SharedArrayBuffer`) works even when the portal itself is hosted on GitHub Pages:

```text
/apps/pc/*
  Document-Isolation-Policy: isolate-and-require-corp
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: same-origin
```

### `me3-tree.json` (for the Custom Static Host provider)

```json
{
  "version": 1,
  "commitSha": "abc1234",
  "files": [
    { "path": "index.html", "sha": "sha256-...", "size": 1024 },
    { "path": "assets/app.js", "sha": "sha256-...", "size": 42000 }
  ]
}
```

---

## Pluggable `SourceProvider` Architecture

Providers live in `src/providers/` and implement a minimal interface (`src/providers/types.ts`):

```ts
export interface SourceProvider<TConfig = unknown> {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  label(cfg: TConfig): string;
  validate(cfg: TConfig): ValidationResult;
  resolveTree(cfg: TConfig, fetchFn?: FetchFn): Promise<ResolvedTree>;
  fetchBlob(cfg: TConfig, entry: TreeEntry, fetchFn?: FetchFn): Promise<Uint8Array>;
}
```

Built-in providers:
- **`github`** (`src/providers/github.ts`): Private/public GitHub repos via Git Trees + raw Git Blobs API.
- **`http`** (`src/providers/http.ts`): Any static HTTP/HTTPS host, CDN, Tailnet fileserver, or local server.

Adding Forgejo/Gitea, Tailnet `tb-files`, S3/R2, or File System Access API local folders only requires implementing those two async methods and registering the provider in `src/providers/index.ts`.

---

## Packaging & Self-Hosting Nexus OS

### 1. Build a private bundle

Use `pnpm pack:bundle` to build Nexus desktop (`NEXUS_BASE=./`), the network adapters (`/adapters/tailnet/` and `/adapters/wireguard/` by default), and any `tailnet-browser` apps (`TB_BASE=./`) into `.bundle-out/` (gitignored), along with merged `_headers`, `me3.json`, and `me3-tree.json`:

```sh
# Default: Nexus desktop + tailnet & wireguard adapters + files,remote,cwc,t3 apps
pnpm pack:bundle

# Build a WireGuard-first fork bundle (sets VITE_DEFAULT_NETWORK_ADAPTER=wireguard & me3.json defaultNetworkAdapter)
pnpm pack:bundle --default-adapter wireguard

# Choose specific adapters (tailnet, wireguard, or none) and apps
pnpm pack:bundle --adapters wireguard --default-adapter wireguard --apps pc,t3

# Fast re-index without rebuilding dist/ outputs
pnpm pack:bundle --skip-build
```

### Network Stack: Tailnet & WireGuard

Every default bundle ships both **Tailnet (Tailscale)** and **WireGuard** as first-class networking stacks—with **WireGuard requiring zero Tailscale account** (works offline out of the box in Instant Local VM Mode or with your own WireGuard peers and BYO relay):

- **Switch inside Nexus OS:** Open **Settings → Network** (or click the taskbar network indicator) to switch between **WireGuard**, **Tailnet**, and **None** at any time.
- **Switch at launch from `me3`:** Once connected, choose a stack in the compact **Network** selector next to **Boot OS** (saved in `localStorage`), or append `?adapter=wireguard` (`?adapter=tailnet`, `?adapter=none`) to the `/os/` URL.
- **WireGuard-first forks:** Run `pnpm pack:bundle --default-adapter wireguard` so new devices boot directly into WireGuard by default without changing the portal URL.

### 2. Test locally (Custom Static Host & Mock GitHub API)

Serve `.bundle-out/` locally with CORS and a built-in GitHub REST API mock:

```sh
pnpm serve:bundle -- --token my-dev-token
```

- **Custom Static Host**: connect `me3` to `http://127.0.0.1:4190`.
- **Mock Private GitHub Repo**: connect `me3` to any `owner/repo` with API base `http://127.0.0.1:4190/mock-gh` and token `my-dev-token`.

### 3. Push to your own private GitHub repo & boot

1. Create a new **private** GitHub repository (e.g. `https://github.com/<you>/my-nexus-bundle`) and push the contents of `.bundle-out/` to its `main` branch:
   ```sh
   cd .bundle-out
   git init -b main && git add -A && git commit -m "Publish Nexus OS bundle"
   git remote add origin https://github.com/<you>/my-nexus-bundle.git
   git push -u origin main
   ```
2. Create a GitHub **Fine-Grained Personal Access Token** scoped only to that repository with **Contents: Read** permission.
3. Open `https://vanderstack.github.io/me3/`, choose **Private GitHub Repo**, enter `<you>/my-nexus-bundle`, branch `main`, and your token, then click **Connect & Verify** → **Boot OS**.

---

## Development & Deployment

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

Set `ME3_BASE` when building for a subpath (such as GitHub Pages project sites):

```sh
ME3_BASE=/me3/ pnpm build
```

The included `.github/workflows/pages.yml` automatically typechecks, tests, builds, and deploys `dist/` to GitHub Pages on push to `main`.
