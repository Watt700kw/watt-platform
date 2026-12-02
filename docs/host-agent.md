# Hosting on WATT: the host agent

The host agent is the program you run on your own computer to rent out its GPUs through
WATT. It lists the GPUs you choose, runs one container per rental on one of them for the
customer who rented it, stops and removes that container when the rental ends, and tells
WATT what is happening. You are paid 75% of what the customer is charged for every second
WATT confirms your machine was serving them.

This guide covers what the agent does to your machine, what it needs, how to install it,
what you and WATT can and cannot see, and how to stop. The design behind it is
[`docs/marketplace.md`](marketplace.md); the source is [`host-agent/`](../host-agent/), and
everything in it is what runs as root on your machine.

Hosting is invite-only for now: your wallet has to be on WATT's host list before it can
become a host.

---

## 1. Before you start: what you are agreeing to

Read this before anything else. It is the host terms (§16 of the design) in practical form.

- **A customer gets root inside a container on your computer, with one of your GPUs.** A
  container is not a virtual machine. The agent runs it without privileges, with nine
  capabilities, no access to your files, devices or network, and the container engine's
  default security profile; but a flaw in the kernel, the GPU driver or the container
  runtime could still let a determined customer out. Host on a computer that holds nothing
  you are not prepared to lose, keep the kernel and the GPU driver patched, and enable the
  container engine's user-namespace remapping if you can (the agent reports whether it is
  on).
- **Customers connect straight to your public IPv4 address.** Every customer learns that
  address, and with it roughly where your machine is. Their traffic to the internet leaves
  from your address, so complaints about it reach your internet provider and you. The agent
  blocks outbound mail (port 25) and every private, local and link-local destination; it
  does not block the rest of the internet, which is what customers pay for. Forward abuse
  complaints to `abuse@watt.locker` with the time and the port.
- **The agent runs as root**, because it drives the container engine and the firewall, and
  the engine's socket is equivalent to root anyway.
- **What WATT can make your machine do is fixed in the release you install.** WATT can tell
  the agent to start a container and to stop one. It can choose only among the image
  digests compiled into the agent (`host-agent/src/image.ts`), only with the flags fixed in
  its code (`host-agent/src/engine.ts`), only on GPUs you listed, only on a port in the
  range you declared, and only with SSH public keys. It cannot run a command of its
  choosing, mount anything of yours, reach your network, or update the agent. A new image
  means a new release, which you install yourself.
- **You are paid only for time WATT itself confirmed.** A second is billed to the customer,
  and earned by you, only when a heartbeat from your agent and WATT's own probe of the
  container's SSH port both confirmed it. Time WATT could not confirm is not paid, and that
  includes time during an outage on WATT's side. A machine that stops answering for 60
  seconds has its rentals ended.
- **Everything the agent checks on your machine, it checks with software you control.**
  WATT knows you could alter the agent. The host terms say what happens to a host who
  interferes with a rental: the affected rentals are refunded out of your earnings on them,
  and nothing further is paid out.

## 2. Requirements

| Requirement | How to check |
|---|---|
| Linux on x86-64, with cgroup v2 | `uname -m` prints `x86_64`; `stat -fc %T /sys/fs/cgroup` prints `cgroup2fs` |
| A GPU of a class WATT sells, with MIG off and nothing else running on it | `nvidia-smi --query-gpu=name,memory.total,mig.mode.current --format=csv` and `nvidia-smi --query-compute-apps=gpu_uuid,pid --format=csv` (empty) |
| A GPU driver that supports CUDA 12.4 or newer | `nvidia-smi` shows `CUDA Version: 12.4` or higher in its header |
| The container engine, version 24 or newer | `docker version --format '{{.Server.Version}}'` |
| The GPU container toolkit, 1.17.8 or newer (earlier releases have published container escapes; the agent refuses to start containers below it) | `nvidia-ctk --version` |
| The engine's `live-restore` on | `docker info --format '{{.LiveRestoreEnabled}}'` prints `true` |
| Per-container disk quotas: the engine's data root on XFS mounted with project quotas | `findmnt -no FSTYPE,OPTIONS --target "$(docker info --format '{{.DockerRootDir}}')"` shows `xfs` and `prjquota` |
| For each listed GPU, the vCPUs, RAM and disk of its machine class, plus a reserve for you of at least 2 vCPUs and 8 GB RAM, plus 60 GB free for the image | `nproc`, `free -g`, `df -h "$(docker info --format '{{.DockerRootDir}}')"` |
| A public IPv4 address, reachable from the internet on a TCP port range of at least one port per GPU plus one (100 is recommended) | Your router's WAN address must be public: not `10.x`, `172.16–31.x`, `192.168.x`, or `100.64–127.x` (carrier-grade NAT, which cannot host). One machine per public address. |
| The machine reaches WATT from that same address | WATT lists an address only for a machine whose registration comes from it. A machine whose outbound traffic leaves through another address (a second uplink, a separate egress gateway) is refused: `watt-agent register` names `public_ipv4` and the address the machine was seen from. The agent connects over IPv4. |
| Outbound HTTPS to the WATT API | the agent's registration succeeds |
| Node.js 22.18 or newer | `node --version` |

At most 8 GPUs per machine and 10 machines per host. Machines behind carrier-grade NAT or
without port forwarding cannot host yet.

## 3. Install

1. **Check the requirements** above.
2. **Prepare the container engine.** Put its data root on an XFS filesystem mounted with
   `pquota` (a dedicated disk or partition is simplest), so each rental gets a disk quota.
   Set `"live-restore": true` in `/etc/docker/daemon.json` and restart the engine, so a
   restart of the engine does not kill running rentals. While the machine is listed, hold
   the GPU driver, container engine and GPU container toolkit packages (`apt-mark hold
   <package>` on a system that uses apt): upgrade them only after draining the machine (§7),
   because an upgrade under a running rental drops it.
3. **Open the port range.** Allow the range inbound on the host's firewall and forward it on
   your router to this machine. Only TCP is needed.
4. **Create a host token** on the dashboard's Host tab (or `POST /v1/host/tokens` with your
   session). It is shown once. It can only act as this one machine's agent: it cannot see
   customers, earnings or payouts. The Host tab also fills in `agent.json` (§4) from your
   address, port range and upload speed, and shows each command below ready to copy.
5. **Install the agent.** From the directory that holds `host-agent/` and your
   `agent.json`, copy the agent to `/opt/watt-agent`, write the two files of §4 and install
   the unit:

   ```sh
   install -d -m 0755 /opt/watt-agent /etc/watt-agent
   cp -r host-agent/. /opt/watt-agent/
   install -m 0644 agent.json /etc/watt-agent/agent.json
   install -m 0600 /dev/null /etc/watt-agent/token   # then paste the token into it
   install -m 0644 /opt/watt-agent/systemd/watt-agent.service /etc/systemd/system/
   node /opt/watt-agent/src/main.ts register        # checks the machine and registers it once
   systemctl daemon-reload
   systemctl enable --now watt-agent
   ```

   `register` tells you at once whether the machine meets every requirement, naming each one
   it does not. The unit runs `/usr/bin/node`; if Node is elsewhere, change `ExecStart`.
6. **Watch it come up**: `journalctl -u watt-agent -f`. You will see the registration, the
   image being pulled (several gigabytes, once), and the verification: WATT starts a
   container on each GPU and checks from outside that its SSH port answers. The machine then
   shows as online, and its GPUs as ready.

## 4. Configuration

`/etc/watt-agent/agent.json`, readable by anyone, writable by root:

```json
{
  "api_url": "https://api.watt.locker",
  "public_ipv4": "45.10.20.30",
  "ssh_port_first": 40000,
  "ssh_port_last": 40099,
  "gpus": "all",
  "reserve_vcpus": 2,
  "reserve_ram_gb": 8,
  "uplink_mbps": 500,
  "label": "rig in the garage"
}
```

| Setting | Meaning |
|---|---|
| `api_url` | WATT's API. Must be `https://`. |
| `public_ipv4` | The public address customers connect to. A private or reserved address is refused, and so is one this machine's requests to WATT do not come from. |
| `ssh_port_first`, `ssh_port_last` | The forwarded range. WATT chooses one port in it for each rental; the agent never publishes a port outside it. |
| `gpus` | `"all"`, or a list of GPU UUIDs or indices (`nvidia-smi -L`). GPUs not listed are never reported to WATT and never used. |
| `reserve_vcpus`, `reserve_ram_gb` | What you keep for yourself. At least 2 and 8. Rentals are never given it. |
| `uplink_mbps` | Your upload bandwidth in megabits per second. The agent keeps 20% of it for your own traffic (its heartbeats first among it) and splits the rest evenly, as a ceiling, between the containers. |
| `label` | A name for the machine in your dashboard. |

An unknown setting is refused rather than ignored, so a typo cannot silently change
anything.

`/etc/watt-agent/token` holds the host token and nothing else, owned by root with mode
`0600`. The agent refuses to start if anyone else can read it, and never writes the token to
its journal or its state file.

## 5. What the agent does to your machine

On every start it puts in place, or repairs, the isolation rules, and refuses to run any
container while it cannot:

- a bridge network named `watt` (interface `br-watt`), on which containers cannot reach each
  other;
- an `iptables` chain `WATT-ISOLATION`, jumped to from `DOCKER-USER` for traffic from
  `br-watt`, which drops every private, shared, link-local (including the cloud metadata
  address), loopback and multicast destination, your own public address, and outbound mail,
  and lets the rest of the internet through;
- a chain `WATT-INPUT`, jumped to from `INPUT` for traffic from `br-watt`, which lets
  containers reach no service on your machine at all;
- IPv6 off: `disable_ipv6` on `br-watt`, `ip6tables` drops for `br-watt` in `INPUT` and
  `FORWARD`, and every container started with IPv6 disabled inside, so no service of yours
  listening on `::` can be reached over a link-local address;
- a rate limit on each container's upload, on `br-watt`, from `uplink_mbps`.

It checks these every minute and before every container starts. If they cannot be put back,
it pauses every WATT container and starts nothing.

A rental container runs the image WATT's supplier machines boot, pinned by digest, with one
GPU, the class's CPU, memory, process and disk limits, no swap, no host mounts or devices,
no privileges beyond nine capabilities, the hostname `watt`, two public DNS resolvers rather
than yours, no logs, and the customer's SSH public keys and nothing else of anybody's. Before
each rental and after each one, the agent runs a short check on the GPU: it confirms the GPU
is visible and zeroes all the memory a program can allocate on it, so one customer's data
does not reach the next.

The programs it runs, and nothing else: `docker`, `nvidia-smi`, `nvidia-ctk` (or
`nvidia-container-cli`), `iptables`, `ip6tables` and `tc`. Every one is run with an argument
array, never through a shell. It keeps its state in `/var/lib/watt-agent`.

If it cannot reach WATT for 60 seconds it **pauses** every WATT container, because WATT has
ended those rentals and a container that kept running would be GPU time nobody pays for.
Back in contact, a paused container resumes only if WATT still wants it. After 30 minutes
cut off, it removes them all.

## 6. What you can see, and what you cannot

**About customers.** WATT never sends your machine a customer's name, email, wallet or
payment details. The agent receives their SSH public keys with any comment removed, and
nothing else about them. Customers connect to your address, so their IP addresses reach
your machine as any connection's would. You are root on your machine, so you could
technically look inside their containers; the host terms forbid it, and customers are told
plainly before they rent that a community-hosted machine runs on hardware its host
controls.

**What the agent reports to WATT about your machine.** At registration: the architecture,
kernel version and cgroup version; CPU count, RAM, and free disk on the engine's data root;
for each GPU you listed, its index, UUID, model name, memory, PCI address, MIG state and
process count; the driver and CUDA versions; the engine's version and whether the GPU
toolkit, disk quotas, live-restore and user-namespace remapping are present; your public
address, port range, reserve and label. In each heartbeat (every 15 seconds): each listed
GPU's presence, process count, hardware fault count, temperature, utilisation and memory
in use; which of the release's image digests are present; the free disk; and the state of
each WATT container (starting, running, exited with its exit code).

**What it never reads or reports.** Your files, your other containers and images, your
processes' names or command lines, GPUs you did not list, your hostname, your local
addresses or your LAN. From inside a customer's container it reads nothing at all: no files,
no processes, no commands, no destinations. It knows only what the container engine says
about the container's state.

**What WATT can see.** What the agent reports, and whether each rental's SSH port answers
from the internet. WATT has no login on your machine and no key in any container.

## 7. Running it

- **Logs:** `journalctl -u watt-agent -f`.
- **Status:** `node /opt/watt-agent/src/main.ts status` shows the machine id, the last
  accepted heartbeat, the last problem, the GPUs, and every WATT container with its access
  address. It reads this machine only and sends nothing.
- **Maintenance:** drain the machine first (**Take offline** on the Host tab, or
  `POST /v1/host/machines/{machine_id}/drain`): no new rentals are placed on it, and running
  ones finish. Resume it the same way (**Take rentals again**).
- **Getting paid:** once at least $20 is payable, request a payout on the Host tab (or
  `POST /v1/host/payout-requests`), then email `contact@watt.locker` with the request's id:
  payouts are made by hand, and that email is how the operator hears of a request. The
  operator reviews it, sends USDG to the wallet you sign in with and records the transfer.
  Earnings on a rental become payable 7 days after they were earned and 96 hours after the
  rental ended.
- **Restarting the agent** leaves its containers running; it picks them up again on start.
  Kept short, a restart ends no rental.
- **A new token:** drain the machine, revoke the old token in the dashboard (or
  `DELETE /v1/host/tokens/{token_id}`), create a new one, write it to
  `/etc/watt-agent/token` and restart the agent: the new token takes over the same machine
  at the same address. Revoking a token takes its machine offline at once, so do it only
  when the machine is drained. Revoked mid-rental, the rental ends there, and the agent
  pauses every WATT container the moment WATT refuses its token (it does the same for a
  suspended host or machine); with the new token it removes the ones whose rentals ended.
  Never run two agents with one token: WATT suspends the machine.
- **Upgrading the agent:** drain, wait for rentals to end, replace `/opt/watt-agent`,
  restart. The agent never updates itself.

## 8. How to stop

**For a while.** Drain the machine and wait for its rentals to end, then
`systemctl stop watt-agent`.

**At once, mid-rental.** `systemctl stop watt-agent`, then remove the containers:

```sh
docker ps -aq --filter label=watt.machine | xargs -r docker rm -f -v
```

Running rentals end, their customers pay up to the last second WATT confirmed, and your
machine's record shows the drop.

**For good.** Drain, wait, then:

```sh
systemctl disable --now watt-agent
docker ps -aq --filter label=watt.machine | xargs -r docker rm -f -v
iptables -D DOCKER-USER -i br-watt -j WATT-ISOLATION
iptables -D INPUT -i br-watt -j WATT-INPUT
iptables -F WATT-ISOLATION && iptables -X WATT-ISOLATION
iptables -F WATT-INPUT && iptables -X WATT-INPUT
ip6tables -D INPUT -i br-watt -j DROP
ip6tables -D FORWARD -i br-watt -j DROP
tc qdisc del dev br-watt ingress
docker network rm watt
rm -rf /opt/watt-agent /etc/watt-agent /var/lib/watt-agent /etc/systemd/system/watt-agent.service
```

Then revoke the machine's token in the dashboard (or `DELETE /v1/host/tokens/{token_id}`),
so nothing can speak for the machine again. Matured earnings not under dispute stay
payable after you stop.
