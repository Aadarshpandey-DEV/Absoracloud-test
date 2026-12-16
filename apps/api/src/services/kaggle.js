// ── Kaggle API & Interactive Notebook Integration ──
// Powers both services:
//   • DevBox  — Kaggle GPU kernels (T4×2) or CPU
//   • VPS     — Kaggle CPU-only kernels (no GPU)

import crypto from 'node:crypto';

const KAGGLE_API = 'https://www.kaggle.com/api/v1';
const KAGGLE_WEB = 'https://www.kaggle.com';

function getAuth() {
    const username = process.env.KAGGLE_USERNAME;
    const key = process.env.KAGGLE_KEY;
    if (!username || !key) throw new Error('Missing KAGGLE_USERNAME or KAGGLE_KEY');
    const authHeader = key.startsWith('KGAT_')
        ? `Bearer ${key}`
        : `Basic ${Buffer.from(`${username}:${key}`).toString('base64')}`;
    return { username, key, authHeader };
}

export function buildKernelSlug(service, runnerId) {
    const cleanId = String(runnerId || '').replace(/[^a-zA-Z0-9-]/g, '').toLowerCase();
    return `absoracloud-${service}-${cleanId.slice(-12)}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// DEVBOX — GPU Kernel (T4×2) or CPU
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Triggers a Kaggle GPU/CPU kernel for a DevBox IDE session.
 */

// ─────────────────────────────────────────────────────────────────────────────
// INTERACTIVE NOTEBOOK SESSION (Start Session + Run All via Jupyter WebSocket)
// ─────────────────────────────────────────────────────────────────────────────

function buildNotebookIpynb(scriptText) {
    return JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
            kernelspec: {
                display_name: 'Python 3',
                language: 'python',
                name: 'python3',
            },
            language_info: { name: 'python' },
        },
        cells: [
            {
                cell_type: 'code',
                execution_count: null,
                id: crypto.randomUUID().slice(0, 8),
                metadata: {},
                outputs: [],
                source: String(scriptText || '').split('\n').map((line, i, arr) =>
                    i < arr.length - 1 ? `${line}\n` : line
                ),
            },
        ],
    });
}

function extractXsrfToken(cookieHeader, setCookieHeader = '') {
    const combined = `${cookieHeader}; ${setCookieHeader}`;
    const match = combined.match(/XSRF-TOKEN=([^;\s]+)/i);
    return match ? decodeURIComponent(match[1]) : '';
}

async function getKaggleWebHeaders(cookie) {
    const res = await fetch(`${KAGGLE_WEB}/api/i/users.UsersService/GetCurrentUser`, {
        method: 'POST',
        headers: {
            'Cookie': cookie,
            'Content-Type': 'application/json',
            'Origin': KAGGLE_WEB,
            'Referer': `${KAGGLE_WEB}/`,
        },
        body: '{}',
    });
    const setCookie = res.headers.get('set-cookie') || '';
    const xsrf = extractXsrfToken(cookie, setCookie);
    return {
        'Cookie': cookie,
        'Content-Type': 'application/json',
        'Origin': KAGGLE_WEB,
        'Referer': `${KAGGLE_WEB}/`,
        ...(xsrf ? { 'X-XSRF-TOKEN': xsrf } : {}),
    };
}

async function postKaggleInternal(path, headers, body) {
    const res = await fetch(`${KAGGLE_WEB}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
    });
    const text = await res.text().catch(() => '');
    let data = null;
    try { data = JSON.parse(text); } catch (_) {}
    return { ok: res.ok, status: res.status, data, text };
}

async function startInteractiveSession({ username, kernelSlug, isGpu, cookie }) {
    const headers = await getKaggleWebHeaders(cookie);
    const fullSlug = `${username}/${kernelSlug}`;

    // 1. Resolve kernelId & kernelVersionId via GetKernelViewModel
    let vm = await postKaggleInternal('/api/i/kernels.KernelsService/GetKernelViewModel', headers, {
        userName: username,
        kernelSlug,
    });
    if (vm.status === 404) {
        vm = await postKaggleInternal('/requests/KernelsService/GetKernelViewModel', headers, {
            userName: username,
            kernelSlug,
        });
    }
    const kernelId = vm.data?.kernel?.id || vm.data?.kernelId || vm.data?.id;
    const kernelVersionId = vm.data?.kernelVersion?.id || vm.data?.kernelVersionId || vm.data?.currentVersionId;

    // 2. Get or Create interactive KernelSession
    const sessionPayload = {
        ...(kernelId ? { kernelId } : {}),
        ...(kernelVersionId ? { kernelVersionId } : {}),
        kernelSlug: fullSlug,
        versionType: 'interactive',
        accelerator: isGpu ? 'GPU_TESLA_T4_X2' : 'NONE',
        enableInternet: true,
    };

    let startRes = await postKaggleInternal('/api/i/kernels.KernelsService/GetOrCreateKernelSession', headers, sessionPayload);
    if (startRes.status === 404) {
        startRes = await postKaggleInternal('/requests/KernelsService/GetOrCreateKernelSession', headers, sessionPayload);
    }
    if (!startRes.ok) {
        let createRes = await postKaggleInternal('/api/i/kernels.KernelsService/CreateKernelSession', headers, sessionPayload);
        if (createRes.status === 404) {
            createRes = await postKaggleInternal('/requests/KernelsService/CreateKernelSession', headers, sessionPayload);
        }
        startRes = createRes;
    }

    if (!startRes.ok) {
        throw new Error(`Kaggle interactive session failed (${startRes.status}): ${(startRes.text || '').slice(0, 300)}`);
    }

    let session = startRes.data?.kernelSession || startRes.data?.result || startRes.data || {};

    // 3. Poll until Jupyter proxy URL & auth token are ready (max ~90s)
    for (let attempt = 1; attempt <= 30; attempt++) {
        const jupyterUrl = session?.url || session?.jupyterUrl || session?.proxyUrl || session?.notebookUrl;
        const jupyterToken = session?.token || session?.authToken || session?.jupyterToken || '';
        const state = String(session?.status || session?.state || '').toUpperCase();

        if (jupyterUrl && (!state || state === 'RUNNING' || state === 'IDLE' || state === 'READY')) {
            return { jupyterUrl: jupyterUrl.replace(/\/+$/, ''), jupyterToken, session };
        }

        await new Promise((r) => setTimeout(r, 3000));
        const pollPayload = kernelId ? { kernelId } : { kernelSlug: fullSlug };
        let pollRes = await postKaggleInternal('/api/i/kernels.KernelsService/GetOrCreateKernelSession', headers, pollPayload);
        if (pollRes.status === 404) {
            pollRes = await postKaggleInternal('/requests/KernelsService/GetOrCreateKernelSession', headers, pollPayload);
        }
        if (pollRes.ok && pollRes.data) {
            session = pollRes.data.kernelSession || pollRes.data.result || pollRes.data;
        }
    }

    throw new Error(`Timed out waiting for interactive Kaggle session for ${fullSlug}`);
}

async function runCodeViaJupyterWs({ jupyterUrl, jupyterToken, cookie, scriptText }) {
    const authHeaders = {
        'Cookie': cookie,
        ...(jupyterToken ? { 'Authorization': `token ${jupyterToken}` } : {}),
    };

    // Ensure a live Python kernel exists on the Jupyter server
    const listRes = await fetch(`${jupyterUrl}/api/kernels`, { headers: authHeaders });
    let kernels = listRes.ok ? await listRes.json().catch(() => []) : [];
    let kernel = Array.isArray(kernels) && kernels.length > 0 ? kernels[0] : null;

    if (!kernel?.id) {
        const createRes = await fetch(`${jupyterUrl}/api/kernels`, {
            method: 'POST',
            headers: { ...authHeaders, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'python3' }),
        });
        if (!createRes.ok) {
            const text = await createRes.text().catch(() => '');
            throw new Error(`Jupyter kernel create failed (${createRes.status}): ${text.slice(0, 200)}`);
        }
        kernel = await createRes.json();
    }

    const wsBase = jupyterUrl.replace(/^http/i, 'ws');
    const tokenQuery = jupyterToken ? `?token=${encodeURIComponent(jupyterToken)}` : '';
    const wsUrl = `${wsBase}/api/kernels/${encodeURIComponent(kernel.id)}/channels${tokenQuery}`;

    const msgId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();

    let WsClient = globalThis.WebSocket;
    let wsOptions = undefined;
    try {
        const wsMod = await import('ws');
        WsClient = wsMod.default || wsMod.WebSocket || WsClient;
        wsOptions = { headers: { Cookie: cookie } };
    } catch (_) {
        // Node 22+/24+ provides globalThis.WebSocket natively
    }
    if (!WsClient) {
        throw new Error('No WebSocket implementation available');
    }

    await new Promise((resolve, reject) => {
        const ws = wsOptions ? new WsClient(wsUrl, wsOptions) : new WsClient(wsUrl);
        const timeout = setTimeout(() => {
            ws.close();
            reject(new Error('Jupyter WebSocket execute_request timed out'));
        }, 20_000);

        const onOpen = () => {
            ws.send(JSON.stringify({
                header: {
                    msg_id: msgId,
                    username: 'absoracloud',
                    session: sessionId,
                    msg_type: 'execute_request',
                    version: '5.3',
                },
                parent_header: {},
                metadata: {},
                content: {
                    code: scriptText,
                    silent: false,
                    store_history: true,
                    user_expressions: {},
                    allow_stdin: false,
                    stop_on_error: true,
                },
                channel: 'shell',
            }));
        };

        const onMessage = (evOrRaw) => {
            try {
                const rawText = typeof evOrRaw === 'string'
                    ? evOrRaw
                    : (evOrRaw?.data !== undefined ? String(evOrRaw.data) : evOrRaw.toString());
                const msg = JSON.parse(rawText);
                if (msg?.parent_header?.msg_id === msgId) {
                    if (msg.msg_type === 'execute_input' || (msg.msg_type === 'status' && msg.content?.execution_state === 'busy')) {
                        clearTimeout(timeout);
                        ws.close();
                        resolve({ started: true, kernelId: kernel.id });
                    }
                }
            } catch (_) {}
        };

        const onError = (err) => {
            clearTimeout(timeout);
            reject(err instanceof Error ? err : new Error(err?.message || 'WebSocket connection error'));
        };

        if (typeof ws.on === 'function') {
            ws.on('open', onOpen);
            ws.on('message', onMessage);
            ws.on('error', onError);
        } else {
            ws.addEventListener('open', onOpen);
            ws.addEventListener('message', onMessage);
            ws.addEventListener('error', onError);
        }
    });

    return { kernelId: kernel.id, jupyterUrl };
}

async function launchInteractiveOrFallback({ username, authHeader, kernelSlug, title, scriptText, isGpu }) {
    const interactiveEnabled = process.env.KAGGLE_INTERACTIVE_MODE !== 'false';
    const cookie = (process.env.KAGGLE_COOKIE || '').trim();

    if (interactiveEnabled && cookie) {
        try {
            // Sync notebook metadata/code as .ipynb first unless explicitly skipped
            if (process.env.KAGGLE_SKIP_PUSH !== 'true') {
                await fetch(`${KAGGLE_API}/kernels/push`, {
                    method: 'POST',
                    headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        slug: `${username}/${kernelSlug}`,
                        newTitle: title,
                        text: buildNotebookIpynb(scriptText),
                        language: 'python',
                        kernelType: 'notebook',
                        isPrivate: true,
                        enableGpu: isGpu,
                        enable_gpu: isGpu,
                        enableInternet: true,
                        enable_internet: true,
                    }),
                }).catch(() => {});
            }

            const { jupyterUrl, jupyterToken } = await startInteractiveSession({
                username,
                kernelSlug,
                isGpu,
                cookie,
            });
            const execResult = await runCodeViaJupyterWs({
                jupyterUrl,
                jupyterToken,
                cookie,
                scriptText,
            });
            console.log(`[Kaggle] Interactive session started & cells executed for ${username}/${kernelSlug} (kernel ${execResult.kernelId})`);
            return { mode: 'interactive', slug: `${username}/${kernelSlug}`, ...execResult };
        } catch (err) {
            console.warn(`[Kaggle] Interactive launch failed for ${username}/${kernelSlug} (${err.message}); falling back to headless push.`);
        }
    } else if (interactiveEnabled && !cookie) {
        console.warn('[Kaggle] KAGGLE_COOKIE is not set — falling back to headless kernels/push.');
    }

    const res = await fetch(`${KAGGLE_API}/kernels/push`, {
        method: 'POST',
        headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            slug: `${username}/${kernelSlug}`,
            newTitle: title,
            text: scriptText,
            language: 'python',
            kernelType: 'script',
            isPrivate: true,
            enableGpu: isGpu,
            enable_gpu: isGpu,
            enableInternet: true,
            enable_internet: true,
        }),
    });

    if (!res.ok) {
        const text = await res.text();
        throw new Error(`Kaggle kernel push failed (${res.status}): ${text}`);
    }
    return await res.json();
}

export async function triggerKaggleKernel(sessionKey, userId, plan, config = {}) {
    const { username, authHeader } = getAuth();
    const runnerId = config.runner_id || `devbox-runner-${sessionKey.slice(-8)}`;
    const kernelSlug = buildKernelSlug('devbox', runnerId);
    const isGpu = config.runtime !== 'cpu';

    return launchInteractiveOrFallback({
        username,
        authHeader,
        kernelSlug,
        title: `AbsoraCloud DevBox Pool — ${runnerId} (${crypto.randomUUID().slice(0, 6)})`,
        scriptText: buildDevBoxScript(runnerId, sessionKey, userId, plan, config),
        isGpu,
    });
}

// ─────────────────────────────────────────────────────────────────────────────
// VPS — CPU-only Kernel (no GPU)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Triggers a Kaggle CPU-only kernel for a VPS pooled runner session.
 */
export async function triggerVPSKernel(sessionKey, userId, plan, config = {}) {
    const { username, authHeader } = getAuth();
    const runnerId = config.runner_id || `vps-runner-${sessionKey.slice(-8)}`;
    const kernelSlug = buildKernelSlug('vps', runnerId);

    return launchInteractiveOrFallback({
        username,
        authHeader,
        kernelSlug,
        title: `AbsoraCloud VPS Pool — ${runnerId} (${crypto.randomUUID().slice(0, 6)})`,
        scriptText: buildVPSScript(runnerId, sessionKey, userId, plan, config),
        isGpu: false,
    });
}

// ─────────────────────────────────────────────────────────────────────────────
// STATUS CHECKS
// ─────────────────────────────────────────────────────────────────────────────

export async function getKernelStatus(kernelSlug) {
    const { username, authHeader } = getAuth();
    // Strip optional "username/" prefix so kernelSlug query param is never double-prefixed
    const cleanSlug = String(kernelSlug || '').includes('/')
        ? String(kernelSlug).split('/').pop()
        : String(kernelSlug || '');
    const res = await fetch(
        `${KAGGLE_API}/kernels/status?userName=${encodeURIComponent(username)}&kernelSlug=${encodeURIComponent(cleanSlug)}`,
        { headers: { 'Authorization': authHeader } }
    );
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Kaggle kernel status failed (${res.status}): ${text}`);
    }
    return await res.json();
}

export async function getDevBoxKernelStatus(runnerIdOrSessionKey) {
    const runnerId = runnerIdOrSessionKey
        ? (String(runnerIdOrSessionKey).startsWith('devbox-runner-')
            ? runnerIdOrSessionKey
            : `devbox-runner-${String(runnerIdOrSessionKey).slice(-8)}`)
        : '';
    const slug = runnerId ? buildKernelSlug('devbox', runnerId) : 'absoracloud-devbox';
    return getKernelStatus(slug);
}

export async function getVPSKernelStatus(runnerIdOrSessionKey) {
    const runnerId = runnerIdOrSessionKey
        ? (String(runnerIdOrSessionKey).startsWith('vps-runner-')
            ? runnerIdOrSessionKey
            : `vps-runner-${String(runnerIdOrSessionKey).slice(-8)}`)
        : '';
    const slug = runnerId ? buildKernelSlug('vps', runnerId) : 'absoracloud-vps';
    return getKernelStatus(slug);
}

// ─────────────────────────────────────────────────────────────────────────────
// KERNEL SCRIPTS (Multi-Tenant Pooled Runner with Auto-Shutdown on 0 Users)
// ─────────────────────────────────────────────────────────────────────────────

export function buildDevBoxScript(runnerId, initialSessionKey, userId, plan, config = {}) {
    const apiUrl = (process.env.API_URL || 'https://absoracloud-test.onrender.com').replace(/\/+$/, '');
    const secret = process.env.WORKER_SECRET || '';
    const timeoutS = Number(config.timeout_seconds) || 14400;
    const capacity = Number(config.capacity) || 2;
    const initPass = config.term_pass || '';
    const runnerType = config.runtime === 'cpu' ? 'kaggle_cpu' : 'kaggle_gpu';

    return `
# AbsoraCloud DevBox Multi-Tenant Runner
# Runner: ${String(runnerId).replace(/[\r\n]/g, '')} | Capacity: ${capacity} | Type: ${runnerType}
import subprocess, os, signal, time, requests, re, sys, json

RUNNER_ID       = ${JSON.stringify(String(runnerId))}
RUNNER_TYPE     = ${JSON.stringify(String(runnerType))}
API_URL         = ${JSON.stringify(String(apiUrl))}
WORKER_SECRET   = ${JSON.stringify(String(secret))}
INITIAL_SESSION = ${JSON.stringify(String(initialSessionKey || ''))}
INITIAL_PASS    = ${JSON.stringify(String(initPass || ''))}
CAPACITY        = ${capacity}
TIMEOUT_SEC     = ${timeoutS}
BASE_PORT       = 7860

subprocess.run(["pip", "install", "-q", "requests"], check=False)
subprocess.run(["bash", "-c", "wget -q https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -O /usr/local/bin/cloudflared && chmod +x /usr/local/bin/cloudflared"], check=False)
subprocess.run(["bash", "-c", "which jupyter >/dev/null 2>&1 || pip install -q jupyterlab"], check=False)
subprocess.run(["pip", "install", "-q", "ipykernel"], check=False)

# ── Register Custom Jupyter Kernels (Standard CPU & 2× Tesla T4 GPU) ──
KERNELS = {
    "python3-cpu": {
        "argv": [sys.executable, "-m", "ipykernel_launcher", "-f", "{connection_file}"],
        "display_name": "Python 3 (Standard CPU)",
        "language": "python",
        "metadata": {"debugger": True},
        "env": {
            "CUDA_VISIBLE_DEVICES": ""
        }
    },
    "python3-gpu-t4x2": {
        "argv": [sys.executable, "-m", "ipykernel_launcher", "-f", "{connection_file}"],
        "display_name": "Python 3 (2× Tesla T4 GPU)",
        "language": "python",
        "metadata": {"debugger": True},
        "env": {
            "CUDA_VISIBLE_DEVICES": "0,1",
            "CUDA_DEVICE_ORDER": "PCI_BUS_ID",
            "CUDA_HOME": "/usr/local/cuda",
            "PATH": "/usr/local/nvidia/bin:/opt/bin:/usr/local/cuda/bin:/opt/conda/bin:/usr/local/bin:/usr/bin:/bin",
            "LD_LIBRARY_PATH": "/usr/local/nvidia/lib64:/usr/local/nvidia/lib:/usr/local/cuda/lib64:/opt/conda/lib:/usr/lib/x86_64-linux-gnu",
            "NVIDIA_VISIBLE_DEVICES": "all"
        }
    }
}

for base in ["/usr/local/share/jupyter/kernels", "/opt/conda/share/jupyter/kernels", "/usr/share/jupyter/kernels"]:
    try:
        if not os.path.exists(os.path.dirname(base)):
            continue
        for k_id, k_spec in KERNELS.items():
            k_dir = os.path.join(base, k_id)
            os.makedirs(k_dir, exist_ok=True)
            k_file = os.path.join(k_dir, "kernel.json")
            with open(k_file, "w") as f:
                json.dump(k_spec, f, indent=2)
            os.chmod(k_file, 0o644)
            os.chmod(k_dir, 0o755)
    except Exception as e:
        print(f"Warning registering kernels in {base}:", e)

# ── Host Hardening & Sandbox Shielding ──
ADMIN_DIR = "/tmp/.absora_admin"
os.makedirs(ADMIN_DIR, mode=0o700, exist_ok=True)
os.chmod(ADMIN_DIR, 0o700)
subprocess.run(["mount", "-o", "remount,rw,hidepid=2", "/proc"], check=False)

# Pre-initialize CUDA under root so kernel driver creates UVM & caps nodes
subprocess.run([sys.executable, "-c", "import torch; torch.cuda.is_available()"], check=False)

# GPU access: Fix permissions on all NVIDIA device nodes and make /dev/nvidia-caps directory traversable (0755)
subprocess.run(["bash", "-c", """
    find /dev -name 'nvidia*' -type c -exec chmod 666 {} + 2>/dev/null || true
    find /dev -name 'nvidia*' -type d -exec chmod 755 {} + 2>/dev/null || true
    chmod 666 /dev/nvidia* /dev/nvidia-uvm* /dev/nvidiactl 2>/dev/null || true
    groupadd -f video; groupadd -f sandbox_users
"""], check=False)

# Deny sudo to sandboxed users
subprocess.run(["bash", "-c", "mkdir -p /etc/sudoers.d && echo '%sandbox_users ALL=(ALL) !ALL' > /etc/sudoers.d/99-absora && chmod 440 /etc/sudoers.d/99-absora 2>/dev/null"], check=False)

try:
    requests.post(f"{API_URL}/api/worker/register",
        json={"runner_id": RUNNER_ID, "type": RUNNER_TYPE, "service": "devbox", "capacity": CAPACITY},
        headers={"X-Worker-Secret": WORKER_SECRET}, timeout=10)
    print(f"✅ DevBox runner {RUNNER_ID} ({RUNNER_TYPE}) registered with capacity {CAPACITY}")
except Exception as e:
    print("Devbox register error:", e)

sessions = {}
free_ports = [BASE_PORT + i + 1 for i in range(CAPACITY)]
idle_start = None

def kill_proc_group(proc):
    if not proc:
        return
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass

def start_session(session_key, term_pass):
    if not free_ports:
        print(f"⚠️ No free port for session {session_key}")
        return
    port = free_ports.pop(0)

    # ── Per-Session Unprivileged Sandbox ──
    clean_id = re.sub(r"[^a-zA-Z0-9]", "", session_key)[-8:].lower()
    box_user = f"box_{clean_id}"
    box_home = f"/home/{box_user}"

    subprocess.run(["useradd", "-m", "-d", box_home, "-s", "/bin/bash", "-g", "sandbox_users", box_user], check=False)
    subprocess.run(["usermod", "-aG", "video", box_user], check=False)
    os.chmod(box_home, 0o700)

    subprocess.run(["bash", "-c", "find /dev -name 'nvidia*' -type c -exec chmod 666 {} + 2>/dev/null; find /dev -name 'nvidia*' -type d -exec chmod 755 {} + 2>/dev/null"], check=False)

    try:
        with open(f"{box_home}/.bashrc", "a") as f:
            print("export PATH=/usr/local/nvidia/bin:/opt/bin:/usr/local/cuda/bin:/opt/conda/bin:$PATH:/usr/local/bin:~/.local/bin", file=f)
            print("export CUDA_HOME=/usr/local/cuda", file=f)
            print("export LD_LIBRARY_PATH=/usr/local/nvidia/lib64:/usr/local/nvidia/lib:/usr/local/cuda/lib64:/opt/conda/lib:$LD_LIBRARY_PATH", file=f)
            print("export CUDA_DEVICE_ORDER=PCI_BUS_ID", file=f)
            print("export NVIDIA_VISIBLE_DEVICES=all", file=f)
    except Exception:
        pass

    user_kernels_dir = f"{box_home}/.local/share/jupyter/kernels"
    for k_id, k_spec in KERNELS.items():
        try:
            target_dir = f"{user_kernels_dir}/{k_id}"
            os.makedirs(target_dir, exist_ok=True)
            with open(f"{target_dir}/kernel.json", "w") as f:
                json.dump(k_spec, f, indent=2)
        except Exception:
            pass

    subprocess.run(["chown", "-R", f"{box_user}:sandbox_users", box_home], check=False)

    jupyter_log = f"{box_home}/.jupyter_server.log"
    jupyter_args = [
        "jupyter", "lab",
        "--ip=0.0.0.0",
        f"--port={port}",
        "--no-browser",
        "--IdentityProvider.token=",
        "--ServerApp.token=",
        "--ServerApp.password=",
        "--ServerApp.disable_check_xsrf=True",
        "--ServerApp.allow_origin=*",
        "--ServerApp.allow_remote_access=True",
        f"--ServerApp.root_dir={box_home}"
    ]
    jupyter_cmd = " ".join(jupyter_args)
    full_cmd = f"runuser -l {box_user} -c '{jupyter_cmd}' > {jupyter_log} 2>&1"
    devbox_proc = subprocess.Popen(["bash", "-c", full_cmd], start_new_session=True)

    for _ in range(25):
        time.sleep(1)
        res = subprocess.run(["bash", "-c", f"curl -s -o /dev/null -w '%{{http_code}}' http://127.0.0.1:{port}/lab || true"], capture_output=True, text=True)
        if res.stdout.strip() in ["200", "302"]:
            print(f"✅ JupyterLab ready and listening on port {port}")
            break

    log_file = f"{ADMIN_DIR}/cf_devbox_{port}.log"
    if os.path.exists(log_file):
        os.remove(log_file)
    cf_cmd = f"/usr/local/bin/cloudflared tunnel --url http://127.0.0.1:{port} 2>&1 | tee {log_file}"
    cf_proc = subprocess.Popen(["bash", "-c", cf_cmd], start_new_session=True)

    sessions[session_key] = {
        "port": port,
        "devbox_proc": devbox_proc,
        "cf_proc": cf_proc,
        "url": None,
        "log_file": log_file,
        "io_log_file": jupyter_log,
        "last_io_offset": 0,
        "poll_count": 0,
        "box_user": box_user
    }
    print(f"🚀 Started DevBox JupyterLab session {session_key} (sandboxed user {box_user}) on port {port}")

def stop_session(session_key):
    if session_key in sessions:
        info = sessions.pop(session_key)
        box_user = info.get("box_user")
        if box_user:
            subprocess.run(["pkill", "-9", "-u", box_user], check=False)
        kill_proc_group(info.get("devbox_proc"))
        kill_proc_group(info.get("cf_proc"))
        free_ports.append(info["port"])
        print(f"🛑 Stopped DevBox session {session_key} (freed port {info['port']})")

def check_session_urls():
    for sk, info in list(sessions.items()):
        if not info["url"] and info["poll_count"] < 40:
            info["poll_count"] += 1
            if os.path.exists(info["log_file"]):
                try:
                    with open(info["log_file"], "r", errors="ignore") as f:
                        log = f.read()
                    urls = re.findall(r"https://[\\w-]+\\.trycloudflare\\.com", log)
                    if urls:
                        info["url"] = urls[0]
                        print(f"✅ DevBox session {sk} live at: {urls[0]}")
                        requests.post(f"{API_URL}/api/worker/session_update",
                            json={"session_key": sk, "status": "active", "tunnel_url": urls[0]},
                            headers={"X-Worker-Secret": WORKER_SECRET}, timeout=10)
                except Exception as e:
                    print(f"Devbox tunnel parse error for {sk}:", e)

def sync_session_io_logs():
    for sk, info in list(sessions.items()):
        io_file = info.get("io_log_file")
        if io_file and os.path.exists(io_file):
            try:
                curr_size = os.path.getsize(io_file)
                last_offset = info.get("last_io_offset", 0)
                if curr_size > last_offset:
                    with open(io_file, "r", errors="ignore") as f:
                        f.seek(last_offset)
                        chunk = f.read(65536)
                        info["last_io_offset"] = f.tell()
                    if chunk:
                        requests.post(f"{API_URL}/api/worker/session_logs",
                            json={"session_key": sk, "runner_id": RUNNER_ID, "logs": chunk},
                            headers={"X-Worker-Secret": WORKER_SECRET}, timeout=5)
            except Exception:
                pass

if INITIAL_SESSION:
    start_session(INITIAL_SESSION, INITIAL_PASS)

start_time = time.time()
while True:
    time.sleep(10)
    if time.time() - start_time > TIMEOUT_SEC:
        print("⏱️ Max DevBox runner lifetime reached. Shutting down.")
        break

    check_session_urls()
    sync_session_io_logs()

    try:
        r = requests.post(f"{API_URL}/api/worker/runner_heartbeat",
            json={"runner_id": RUNNER_ID, "active_count": len(sessions)},
            headers={"X-Worker-Secret": WORKER_SECRET}, timeout=10)
        data = r.json()
        if data.get("kill"):
            print("🛑 Kill signal received for DevBox runner.")
            break

        assignments = data.get("assignments", [])
        assigned_keys = {a["session_key"] for a in assignments}

        for sk in list(sessions.keys()):
            if sk not in assigned_keys:
                stop_session(sk)

        for a in assignments:
            sk = a["session_key"]
            if sk not in sessions:
                start_session(sk, a.get("term_pass", ""))

    except Exception as e:
        print("Devbox heartbeat poll error:", e)

    if len(sessions) == 0:
        if idle_start is None:
            idle_start = time.time()
            print("⏳ DevBox runner has 0 active sessions. Idle countdown started (300s)...")
        elif time.time() - idle_start > 300:
            print("⏱️ Idle timeout (300s) reached with 0 active users. Cleanly shutting down DevBox runner.")
            try:
                requests.post(f"{API_URL}/api/worker/runner_shutdown",
                    json={"runner_id": RUNNER_ID, "reason": "idle_timeout_300s"},
                    headers={"X-Worker-Secret": WORKER_SECRET}, timeout=5)
            except Exception:
                pass
            break
    else:
        if idle_start is not None:
            print("⚡ New DevBox session connected. Idle countdown reset.")
        idle_start = None

for sk in list(sessions.keys()):
    stop_session(sk)
subprocess.run(["pkill", "-9", "-f", "cloudflared"], check=False)
subprocess.run(["pkill", "-9", "-f", "jupyter"], check=False)
print("🏁 DevBox runner shut down complete.")
sys.exit(0)
`.trim();
}

export function buildVPSScript(runnerId, initialSessionKey, userId, plan, config = {}) {
    const apiUrl = (process.env.API_URL || 'https://absoracloud-test.onrender.com').replace(/\/+$/, '');
    const secret = process.env.WORKER_SECRET || '';
    const timeoutS = Number(config.timeout_seconds) || 14400;
    const capacity = Number(config.capacity) || 4;
    const initPass = config.term_pass || '';

    return `
# AbsoraCloud VPS Multi-Tenant Runner (CPU-only)
# Runner: ${String(runnerId).replace(/[\r\n]/g, '')} | Capacity: ${capacity}
import subprocess, os, signal, time, requests, re, sys

RUNNER_ID       = ${JSON.stringify(String(runnerId))}
API_URL         = ${JSON.stringify(String(apiUrl))}
WORKER_SECRET   = ${JSON.stringify(String(secret))}
INITIAL_SESSION = ${JSON.stringify(String(initialSessionKey || ''))}
INITIAL_PASS    = ${JSON.stringify(String(initPass || ''))}
CAPACITY        = ${capacity}
TIMEOUT_SEC     = ${timeoutS}
BASE_PORT       = 7860

subprocess.run(["pip", "install", "-q", "requests"], check=False)
subprocess.run(["bash", "-c", "curl -sLo /usr/local/bin/ttyd https://github.com/tsl0922/ttyd/releases/download/1.7.7/ttyd.x86_64 && chmod +x /usr/local/bin/ttyd"], check=False)
subprocess.run(["bash", "-c", "wget -q https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -O /usr/local/bin/cloudflared && chmod +x /usr/local/bin/cloudflared"], check=False)

# ── Host Hardening & Sandbox Shielding ──
ADMIN_DIR = "/tmp/.absora_admin"
os.makedirs(ADMIN_DIR, mode=0o700, exist_ok=True)
os.chmod(ADMIN_DIR, 0o700)
subprocess.run(["mount", "-o", "remount,rw,hidepid=2", "/proc"], check=False)
subprocess.run(["groupadd", "-f", "sandbox_users"], check=False)
subprocess.run(["bash", "-c", "mkdir -p /etc/sudoers.d && echo '%sandbox_users ALL=(ALL) !ALL' > /etc/sudoers.d/99-absora && chmod 440 /etc/sudoers.d/99-absora 2>/dev/null"], check=False)

try:
    requests.post(f"{API_URL}/api/worker/register",
        json={"runner_id": RUNNER_ID, "type": "kaggle_cpu", "service": "vps", "capacity": CAPACITY},
        headers={"X-Worker-Secret": WORKER_SECRET}, timeout=10)
    print(f"✅ VPS runner {RUNNER_ID} registered with capacity {CAPACITY}")
except Exception as e:
    print("VPS register error:", e)

sessions = {}
free_ports = [BASE_PORT + i + 1 for i in range(CAPACITY)]
idle_start = None

def kill_proc_group(proc):
    if not proc:
        return
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass

def start_session(session_key, term_pass):
    if not free_ports:
        print(f"⚠️ No free port for session {session_key}")
        return
    port = free_ports.pop(0)

    clean_id = re.sub(r"[^a-zA-Z0-9]", "", session_key)[-8:].lower()
    box_user = f"box_{clean_id}"
    box_home = f"/home/{box_user}"

    subprocess.run(["useradd", "-m", "-d", box_home, "-s", "/bin/bash", "-g", "sandbox_users", box_user], check=False)
    os.chmod(box_home, 0o700)
    subprocess.run(["chown", "-R", f"{box_user}:sandbox_users", box_home], check=False)

    try:
        with open(f"{box_home}/.bashrc", "a") as f:
            print("export PATH=$PATH:/usr/local/bin:~/.local/bin", file=f)
    except Exception:
        pass

    io_log_file = f"{box_home}/.session_io.log"
    with open(io_log_file, "a") as f:
        pass
    subprocess.run(["chown", f"{box_user}:sandbox_users", io_log_file], check=False)
    os.chmod(io_log_file, 0o600)

    ttyd_cmd = f"cd {box_home} && /usr/local/bin/ttyd -i 127.0.0.1 -W -p {port} runuser -u {box_user} -- script -q -f -c 'bash -l' {io_log_file}"
    ttyd_proc = subprocess.Popen(["bash", "-c", ttyd_cmd], start_new_session=True)

    log_file = f"{ADMIN_DIR}/cf_vps_{port}.log"
    if os.path.exists(log_file):
        os.remove(log_file)
    cf_cmd = f"/usr/local/bin/cloudflared tunnel --url http://127.0.0.1:{port} 2>&1 | tee {log_file}"
    cf_proc = subprocess.Popen(["bash", "-c", cf_cmd], start_new_session=True)

    sessions[session_key] = {
        "port": port,
        "ttyd_proc": ttyd_proc,
        "cf_proc": cf_proc,
        "url": None,
        "log_file": log_file,
        "io_log_file": io_log_file,
        "last_io_offset": 0,
        "last_activity": time.time(),
        "poll_count": 0,
        "box_user": box_user
    }
    print(f"🚀 Started VPS session {session_key} (sandboxed user {box_user}) on port {port}")

def stop_session(session_key):
    if session_key in sessions:
        info = sessions.pop(session_key)
        box_user = info.get("box_user")
        if box_user:
            subprocess.run(["pkill", "-9", "-u", box_user], check=False)
        io_file = info.get("io_log_file")
        if io_file and os.path.exists(io_file):
            try:
                curr_size = os.path.getsize(io_file)
                last_offset = info.get("last_io_offset", 0)
                if curr_size > last_offset:
                    with open(io_file, "r", errors="ignore") as f:
                        f.seek(last_offset)
                        chunk = f.read()
                    if chunk:
                        requests.post(f"{API_URL}/api/worker/session_logs",
                            json={"session_key": session_key, "runner_id": RUNNER_ID, "logs": chunk},
                            headers={"X-Worker-Secret": WORKER_SECRET}, timeout=5)
            except Exception:
                pass
        kill_proc_group(info.get("ttyd_proc"))
        kill_proc_group(info.get("cf_proc"))
        free_ports.append(info["port"])
        print(f"🛑 Stopped VPS session {session_key} (freed port {info['port']})")

def check_session_urls():
    for sk, info in list(sessions.items()):
        if not info["url"] and info["poll_count"] < 40:
            info["poll_count"] += 1
            if os.path.exists(info["log_file"]):
                try:
                    with open(info["log_file"], "r", errors="ignore") as f:
                        log = f.read()
                    urls = re.findall(r"https://[\\w-]+\\.trycloudflare\\.com", log)
                    if urls:
                        info["url"] = urls[0]
                        print(f"✅ VPS session {sk} live at: {urls[0]}")
                        requests.post(f"{API_URL}/api/worker/session_update",
                            json={"session_key": sk, "status": "active", "tunnel_url": urls[0]},
                            headers={"X-Worker-Secret": WORKER_SECRET}, timeout=10)
                except Exception as e:
                    print(f"VPS tunnel parse error for {sk}:", e)

def sync_session_io_logs():
    now = time.time()
    for sk, info in list(sessions.items()):
        io_file = info.get("io_log_file")
        if io_file and os.path.exists(io_file):
            try:
                curr_size = os.path.getsize(io_file)
                last_offset = info.get("last_io_offset", 0)
                if curr_size > last_offset:
                    info["last_activity"] = now
                    with open(io_file, "r", errors="ignore") as f:
                        f.seek(last_offset)
                        chunk = f.read(65536)
                        info["last_io_offset"] = f.tell()
                    if chunk:
                        requests.post(f"{API_URL}/api/worker/session_logs",
                            json={"session_key": sk, "runner_id": RUNNER_ID, "logs": chunk},
                            headers={"X-Worker-Secret": WORKER_SECRET}, timeout=5)
            except Exception:
                pass

        last_act = info.get("last_activity", now)
        if now - last_act > 900:
            print(f"⏱️ 15-minute idle inactivity timeout reached for VPS session {sk}. Dropping connection to save user quota.")
            try:
                requests.post(f"{API_URL}/api/worker/session_update",
                    json={"session_key": sk, "status": "expired", "reason": "idle_timeout_15m"},
                    headers={"X-Worker-Secret": WORKER_SECRET}, timeout=5)
            except Exception:
                pass
            stop_session(sk)

if INITIAL_SESSION:
    start_session(INITIAL_SESSION, INITIAL_PASS)

start_time = time.time()
while True:
    time.sleep(10)
    if time.time() - start_time > TIMEOUT_SEC:
        print("⏱️ Max VPS runner lifetime reached. Shutting down.")
        break

    check_session_urls()
    sync_session_io_logs()

    try:
        r = requests.post(f"{API_URL}/api/worker/runner_heartbeat",
            json={"runner_id": RUNNER_ID, "active_count": len(sessions)},
            headers={"X-Worker-Secret": WORKER_SECRET}, timeout=10)
        data = r.json()
        if data.get("kill"):
            print("🛑 Kill signal received for VPS runner.")
            break

        assignments = data.get("assignments", [])
        assigned_keys = {a["session_key"] for a in assignments}

        for sk in list(sessions.keys()):
            if sk not in assigned_keys:
                stop_session(sk)

        for a in assignments:
            sk = a["session_key"]
            if sk not in sessions:
                start_session(sk, a.get("term_pass", ""))

    except Exception as e:
        print("VPS heartbeat poll error:", e)

    if len(sessions) == 0:
        if idle_start is None:
            idle_start = time.time()
            print("⏳ VPS runner has 0 active sessions. Idle countdown started (300s)...")
        elif time.time() - idle_start > 300:
            print("⏱️ Idle timeout (300s) reached with 0 active users. Cleanly shutting down VPS runner.")
            try:
                requests.post(f"{API_URL}/api/worker/runner_shutdown",
                    json={"runner_id": RUNNER_ID, "reason": "idle_timeout_300s"},
                    headers={"X-Worker-Secret": WORKER_SECRET}, timeout=5)
            except Exception:
                pass
            break
    else:
        if idle_start is not None:
            print("⚡ New VPS session connected. Idle countdown reset.")
        idle_start = None

for sk in list(sessions.keys()):
    stop_session(sk)
subprocess.run(["pkill", "-9", "-f", "cloudflared"], check=False)
subprocess.run(["pkill", "-9", "-f", "ttyd"], check=False)
print("🏁 VPS runner shut down complete.")
sys.exit(0)
`.trim();
}
