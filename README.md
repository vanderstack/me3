# me3

**me3** is an ultra-lightweight, zero-backend static portal and pluggable Service-Worker bootloader.

Host it anywhere static files can be served (such as GitHub Pages), point it at your own **private GitHub repository** or **custom static host**, and boot a full web OS or application bundle under a local virtual origin (`${BASE}os/`)—complete with SHA-keyed local blob caching and `_headers` support (COOP/COEP/CORP/`Document-Isolation-Policy` for `SharedArrayBuffer`).

- **Zero backend & zero telemetry**: credentials stay strictly in your browser's local IndexedDB and are sent only to your chosen provider.
- **Zero vendor lock-in**: built around a clean `SourceProvider` interface so GitHub is just one adapter alongside generic HTTP hosts (and future Forgejo/Gitea, Tailnet `tb-files`, S3/R2, or local folder adapters).
- **Handles large binaries cleanly**: uses the GitHub Git Blobs API (`Accept: application/vnd.github.raw+json`) up to 100 MB per file—avoiding the `/contents/` API's 1 MB limit—and caches blobs locally by Git SHA in Cache Storage (`me3-blobs-v1`).

---

## Connecting a Private GitHub Repository

1. Open your deployed `me3` portal (e.g. `https://<user>.github.io/me3/`).
2. Select **Private GitHub Repo**.
3. Enter:
   - **Repository**: `owner/repo` or `https://github.com/owner/repo`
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
  "capabilities": ["cross-origin-isolation"]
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
