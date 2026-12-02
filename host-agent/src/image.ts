/**
 * What a WATT container is made of: the image, by digest, and the script it starts with.
 *
 * ## Only the digests compiled in here (D-8)
 *
 * The platform names the image of every job, and this agent runs it only if it is one of
 * `ALLOWED_IMAGES`: an exact repository and an exact digest. A tag is refused because the
 * repository's owner can move it, and any other digest because the repository belongs to
 * a third party and an image's own configuration can trigger a container escape through
 * the GPU toolkit. A compromised platform can therefore choose only among these digests,
 * under the fixed flags of `engine.ts`: a customer's power, not root's. A new image is a
 * new agent release the host installs.
 *
 * The run command is built from the entry here, never from the text the platform sent.
 *
 * The image is a public PyTorch image whose CUDA floor is 12.4 (D-9). Its digest was read
 * from the registry for that tag on 2026-11-30.
 *
 * ## The start script
 *
 * A byte-for-byte copy of the product's `START_SCRIPT`: it sets the login banner, switches
 * password login off and hands over to the image's own `/start.sh`, which writes
 * `PUBLIC_KEY` into `authorized_keys` and starts `sshd`. A repository test asserts the two
 * are identical. It is a constant: nothing the platform sends is ever part of it.
 */

export type AllowedImage = {
  /** As the engine names it, without a registry prefix for the default registry. */
  readonly repository: string;
  /** The tag the digest was read for. Documentation only: the agent never runs a tag. */
  readonly tag: string;
  readonly digest: string;
};

export const ALLOWED_IMAGES: readonly AllowedImage[] = [
  {
    repository: 'runpod/pytorch',
    tag: '2.4.0-py3.11-cuda12.4.1-devel-ubuntu22.04',
    digest: 'sha256:61a4aafb0094cd773f11eefa378929d5a687bd775febeb78eac62fc824141fb5',
  },
];

/** `repository@sha256:…`, the only form an image is ever pulled or run by. */
export function imageRef(image: AllowedImage): string {
  return `${image.repository}@${image.digest}`;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REPOSITORY = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/;

/**
 * A repository as the engine compares it: the default registry's `docker.io/` (or
 * `index.docker.io/`) and its `library/` namespace dropped, so the same image is one string.
 */
export function normalRepository(repository: string): string {
  let name = repository;
  for (const prefix of ['docker.io/', 'index.docker.io/', 'registry-1.docker.io/']) {
    if (name.startsWith(prefix)) name = name.slice(prefix.length);
  }
  if (name.startsWith('library/') && !name.slice('library/'.length).includes('/')) name = name.slice('library/'.length);
  return name;
}

/**
 * The allowlisted image a platform reference names, or null. The reference must be
 * `<repository>@sha256:<64 hex>` exactly: a tag, a tag beside the digest, an uppercase
 * letter or anything else is not an image this agent runs.
 */
export function allowedImage(ref: unknown, allowlist: readonly AllowedImage[]): AllowedImage | null {
  if (typeof ref !== 'string' || ref.length > 256) return null;
  const at = ref.lastIndexOf('@');
  if (at <= 0) return null;
  const repository = ref.slice(0, at);
  const digest = ref.slice(at + 1);
  if (!DIGEST.test(digest)) return null;
  const registryHost = repository.split('/')[0] ?? '';
  const hasRegistry = repository.includes('/') && /[.:]/.test(registryHost);
  const path = hasRegistry ? repository.slice(registryHost.length + 1) : repository;
  if (!REPOSITORY.test(path)) return null;
  if (hasRegistry && !/^[a-z0-9.-]+(:\d{1,5})?$/.test(registryHost)) return null;
  const wanted = normalRepository(repository);
  return allowlist.find((image) => normalRepository(image.repository) === wanted && image.digest === digest) ?? null;
}

/** A copy of the product's start script. Never edit one without the other. */
export const START_SCRIPT = [
  "sed -i -e '/runpod\\.io/d' -e '/For detailed documentation/d' /root/.bashrc 2>/dev/null",
  "printf '%s\\n' '' '  watt' '' '  One whole GPU, billed by the second.' '  Stop the machine in the dashboard when you are done. Stopping deletes it and its disk.' '  Questions: contact@watt.locker' '' > /etc/runpod.txt 2>/dev/null",
  "sed -i -E 's/^#?[[:space:]]*(PasswordAuthentication|KbdInteractiveAuthentication|ChallengeResponseAuthentication)[[:space:]].*/\\1 no/' /etc/ssh/sshd_config 2>/dev/null",
  "grep -q '^PasswordAuthentication no' /etc/ssh/sshd_config 2>/dev/null || echo 'PasswordAuthentication no' >> /etc/ssh/sshd_config",
  "mkdir -p /etc/ssh/sshd_config.d && printf '%s\\n' 'PasswordAuthentication no' 'KbdInteractiveAuthentication no' > /etc/ssh/sshd_config.d/00-watt.conf 2>/dev/null",
  'exec /start.sh',
].join('\n');
