import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

const repo = "SPbUnited-Humanoid/PAcmaHS";
const releases = `https://github.com/${repo}/releases`;
const inputs = {
  "windows-x86_64-nsis": ["nsis", /-setup\.exe$/],
  "linux-x86_64-deb": ["deb", /\.deb$/],
  "darwin-aarch64-app": ["macos", /\.app\.tar\.gz$/],
};

export function updaterConfig(pubkey) {
  if (!pubkey) return {};
  const raw = Buffer.from(pubkey, "base64").toString("utf8");
  if (!raw.startsWith("untrusted comment:") || !raw.includes("\n"))
    throw new Error("PAcmaHS updater public key is not a Tauri signer key");
  return {
    bundle: { createUpdaterArtifacts: true },
    plugins: {
      updater: {
        pubkey,
        requireSignedVersion: true,
        endpoints: [`${releases}/latest/download/latest.json`],
        windows: { installMode: "passive" },
      },
    },
  };
}

export function updatePolicy(mode, pubkey) {
  mode = mode?.trim() || "manual";
  if (mode !== "manual" && mode !== "signed")
    throw new Error("PACMAHS_UPDATE_MODE must be manual or signed");
  if (mode === "manual" && pubkey?.trim())
    throw new Error(
      "Set PACMAHS_UPDATE_MODE=signed when configuring an updater public key",
    );
  if (mode === "signed" && !pubkey?.trim())
    throw new Error("Signed updates require PACMAHS_UPDATER_PUBLIC_KEY");
  return { mode, config: updaterConfig(pubkey?.trim()) };
}

function candidate(dir, filter) {
  const names = readdirSync(dir).filter((file) => filter.test(file));
  if (names.length !== 1)
    throw new Error(
      `Expected exactly one updater matching ${filter} in ${dir}`,
    );
  return join(dir, names[0]);
}

export function stage(platform, bundleRoot, output) {
  const [folder, filter] = inputs[platform];
  const file = candidate(join(bundleRoot, folder), filter);
  const target = join(output, platform);
  mkdirSync(target, { recursive: true });
  for (const suffix of ["", ".sig"])
    copyFileSync(file + suffix, join(target, basename(file) + suffix));
}

export function manifest(root, out, version, notes) {
  if (!/^\d+\.\d+\.\d+$/.test(version))
    throw new Error("Invalid release version");
  const platforms = Object.fromEntries(
    Object.entries(inputs).map(([platform, [, filter]]) => {
      const file = candidate(join(root, `Updater-${platform}`), filter);
      const signature = readFileSync(file + ".sig", "utf8").trim();
      if (!/^[\w+/]+={0,2}$/.test(signature))
        throw new Error(`Invalid or missing updater signature for ${platform}`);
      const name = basename(file);
      copyFileSync(file, join(out, name));
      return [
        platform,
        {
          signature,
          url: `${releases}/download/v${version}/${encodeURIComponent(name)}`,
        },
      ];
    }),
  );
  writeFileSync(
    join(out, "latest.json"),
    JSON.stringify({ version, notes, platforms }, null, 2) + "\n",
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [, , action, a, b, c, d] = process.argv;
  if (action === "mode" || action === "configure") {
    const key = process.env.PACMAHS_UPDATER_PUBLIC_KEY?.trim();
    const { mode, config } = updatePolicy(process.env.PACMAHS_UPDATE_MODE, key);
    if (action === "mode") console.log(mode);
    else writeFileSync(a, JSON.stringify(config));
  } else if (action === "stage") stage(a, b, c);
  else if (action === "manifest") manifest(a, b, c, readFileSync(d, "utf8"));
  else throw new Error("Unknown updater packaging action");
}
