// What the platform needs from the system that runs the workspaces. A backend
// (docker.js) extends WorkspaceRuntime and implements the methods under
// "Implemented by each backend"; everything that does not depend on the
// backend (environment, setup commands, git helpers) lives here. Code outside
// services/runtime/ must not talk to a backend directly.

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

// '64m' / '2g' -> bytes, null for anything else
function sizeToBytes(value) {
  const m = /^([1-9][0-9]{0,5})([mg])$/.exec(String(value || ''));
  return m ? Number(m[1]) * (m[2] === 'g' ? GiB : MiB) : null;
}

// Every environment variable a workspace may get from the platform. A clone
// inherits the snapshot's environment from its image, so any of these that
// the clone does not set itself is overridden with an empty value (e.g. the
// source's GIT_ACCESS_TOKEN or PASSWORD).
const PLATFORM_ENV_KEYS = [
  'PROJECT_TYPE', 'PROJECT_ID', 'VSCODE_PROXY_URI', 'PROXY_DOMAIN',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'PASSWORD',
  'GIT_SERVER_ENABLED', 'GIT_SERVER_URL', 'GIT_ADMIN_USER', 'GIT_ADMIN_PASSWORD', 'GIT_SERVER_EXTERNAL_URL',
  'FORGEJO_USER', 'FORGEJO_TOKEN',
  'GIT_REPO_NAME', 'GIT_REMOTE_URL', 'GIT_WEB_URL',
  'GIT_CLONE_URL', 'GIT_USERNAME', 'GIT_ACCESS_TOKEN',
  'NVIDIA_VISIBLE_DEVICES', 'NVIDIA_DRIVER_CAPABILITIES'
];

// Prepends sandbox_mode = "danger-full-access" to ~/.codex/config.toml unless a
// sandbox_mode is already configured. Under Docker's default seccomp profile
// Codex's own sandbox (bubblewrap) cannot create user namespaces; the
// workspace container is the sandbox. Prepended because TOML top-level keys
// must precede any [table].
const CODEX_SANDBOX_DEFAULT_SCRIPT = `
f="$HOME/.codex/config.toml"
mkdir -p "$HOME/.codex"
if ! grep -qs '^[[:space:]]*sandbox_mode[[:space:]]*=' "$f"; then
  {
    echo '# Set by XaresAICoder: this workspace container is the sandbox. Codex'"'"'s own'
    echo '# sandbox (bubblewrap) needs user namespaces, which the container blocks.'
    echo 'sandbox_mode = "danger-full-access"'
    if [ -f "$f" ]; then cat "$f"; fi
  } > "$f.tmp" && mv "$f.tmp" "$f"
fi
`;

// Runs (as root, without network) in a throwaway container created from a
// clone snapshot. Removes the source workspace's credentials and histories so
// they are not handed to every clone. AI tool logins and transcripts are only
// removed when KEEP_AI_LOGINS != 1 (the teacher can opt in to distributing a
// workshop key). Paths were collected from real workspaces of this platform.
const CLONE_CLEANUP_SCRIPT = `
H=/home/coder
# Platform and git credentials, shell histories (always)
rm -rf "$H/.code-server-auth" "$H/.git-credentials" "$H/.netrc" "$H/.pypirc" \\
  "$H/.bash_history" "$H/.zsh_history" "$H/.python_history" "$H/.node_repl_history" \\
  "$H/.lesshst" "$H/.local/state/lesshst" "$H/.local/share/fish/fish_history" \\
  "$H/.config/gh/hosts.yml" "$H/.local/state/gh"
if [ -d "$H/.ssh" ]; then find "$H/.ssh" -mindepth 1 ! -name known_hosts -exec rm -rf {} +; fi
if [ -f "$H/.npmrc" ]; then sed -i '/_authToken/d; /_auth *=/d; /_password *=/d' "$H/.npmrc"; fi
if [ -f "$H/.config/code-server/config.yaml" ]; then
  sed -i '/^password:/d; /^hashed-password:/d; s/^auth: password/auth: none/' "$H/.config/code-server/config.yaml"
fi
# Credentials embedded in git remote URLs (https://user:token@host/...)
find /workspace "$H" -maxdepth 4 -path '*/.git/config' -type f 2>/dev/null | while read -r f; do
  sed -i -E 's#(url = [A-Za-z][A-Za-z0-9+.-]*://)[^/@[:space:]]+@#\\1#' "$f"
done
if [ "\${KEEP_AI_LOGINS:-0}" != 1 ]; then
  # Claude Code
  rm -rf "$H/.claude/.credentials.json" "$H/.claude.json" "$H/.claude/backups" "$H/.claude/projects" \\
    "$H/.claude/history.jsonl" "$H/.claude/file-history" "$H/.claude/paste-cache" "$H/.claude/shell-snapshots" \\
    "$H/.claude/session-env" "$H/.claude/sessions" "$H/.claude/todos" "$H/.claude/tasks" "$H/.claude/plans" \\
    "$H/.claude/mcp-needs-auth-cache.json"
  # OpenAI Codex
  rm -rf "$H/.codex/auth.json" "$H/.codex/sessions" "$H/.codex/history.jsonl" "$H/.codex/memories" \\
    "$H/.codex/log" "$H/.codex"/state_*.sqlite*
  # OpenCode
  rm -rf "$H/.local/share/opencode/auth.json" "$H/.local/share/opencode/storage" "$H/.local/share/opencode/log" \\
    "$H/.local/share/opencode/snapshot" "$H/.local/share/opencode"/opencode.db*
  # Kilo Code (OpenCode-based backend of the extension)
  rm -rf "$H/.local/share/kilo/auth.json" "$H/.local/share/kilo/storage" "$H/.local/share/kilo/log" \\
    "$H/.local/share/kilo"/*.db*
  # GitHub Copilot CLI (config with login, sessions, history)
  rm -rf "$H/.copilot"
  # Crush, Pi, Cline; Qwen Code (no longer installed, older snapshots)
  rm -rf "$H/.qwen/oauth_creds.json" "$H/.qwen/projects" "$H/.qwen/tmp" \\
    "$H/.local/share/crush/crush.json" "$H/.local/share/crush/hyper.json" "$H/.config/crush/crush.json" \\
    "$H/.pi/agent/auth.json" "$H/.pi/agent/sessions" \\
    "$H/.cline/data/secrets.json" "$H/.cline/data/tasks"
  # Continue and Aider (no longer installed, older snapshots).
  # Continue: legacy JSON config and .env; strip API keys from config.yaml
  rm -rf "$H/.continue/config.json" "$H/.continue/.env" "$H/.continue/dev_data"
  if [ -f "$H/.continue/config.yaml" ]; then sed -i -E '/^[[:space:]]*-?[[:space:]]*apiKey:/d' "$H/.continue/config.yaml"; fi
  # Aider (reads keys from ~/.env and ~/.aider.conf.yml; histories live in the repo)
  rm -rf "$H/.env" "$H/.aider.conf.yml" /workspace/.aider.chat.history.md /workspace/.aider.input.history \\
    /workspace/.aider.tags.cache.v*
fi
echo cleanup-done
`;

class WorkspaceRuntime {
  constructor() {
    // Domain and port configuration
    this.baseDomain = process.env.BASE_DOMAIN || 'localhost';
    this.basePort = process.env.BASE_PORT || '80';
    this.protocol = process.env.PROTOCOL || 'http';
    // Disk usage display configuration
    this.showDiskUsage = process.env.SHOW_DISK_USAGE === 'true';
    // Proxies as reachable from a workspace (host:port)
    this.proxyHost = 'xaresaicoder-mitmproxy-logger:8080'; // mitmproxy container for LLM conversation logging
    this.squidProxyHost = 'xaresaicoder-squid-proxy:3128'; // Squid proxy container for security whitelist filtering
    // Default for workspaces that do not choose themselves (per-workspace sudoEnabled)
    this.workspaceSudoEnabled = process.env.WORKSPACE_SUDO_ENABLED === 'true';
  }

  // --- Implemented by each backend ---

  // New workspace, started and initialized. options: see workspaceProcess(),
  // plus memoryLimit, cpuCores, shmSize, sudoEnabled, proxyIp and
  // onStarted (called once it runs, before it is initialized).
  // Resolves { projectId, containerName, workspaceUrl, status }
  createWorkspace(projectId, projectType, options) { return this.notImplemented('createWorkspace'); }

  // Resolves { success, message, status? } once VS Code answers
  startWorkspace(projectId, proxyMode, proxyIp) { return this.notImplemented('startWorkspace'); }

  // Keeps the files. Resolves { success, message, status? }
  stopWorkspace(projectId) { return this.notImplemented('stopWorkspace'); }

  // Removes the workspace with its files; no error if it does not exist
  // (files left without their workspace are removed too)
  removeWorkspace(projectId) { return this.notImplemented('removeWorkspace'); }

  // { status: 'running' | 'stopped' | 'not_found' | 'error', ... };
  // not_found with filesKept: true if the workspace's files still exist
  getWorkspaceStatus(projectId) { return this.notImplemented('getWorkspaceStatus'); }

  // Map projectId -> status, in one request
  getAllWorkspaceStatuses() { return this.notImplemented('getAllWorkspaceStatuses'); }

  // Runs a bash script as the workspace user: { exitCode, output }
  execInWorkspace(projectId, script, args) { return this.notImplemented('execInWorkspace'); }

  // password null removes the protection; see passwordFiles()
  updateWorkspacePassword(projectId, password) { return this.notImplemented('updateWorkspacePassword'); }

  // TCP ports apps listen on; see parseListeningPorts()
  getListeningPorts(projectId) { return this.notImplemented('getListeningPorts'); }

  // Snapshot of a workspace without its credentials (CLONE_CLEANUP_SCRIPT)
  // for createClone(). Resolves an opaque reference
  createSnapshot(projectId, { keepAiLogins }) { return this.notImplemented('createSnapshot'); }

  // Like createWorkspace, but with the files of the snapshot
  createClone(projectId, snapshot, options) { return this.notImplemented('createClone'); }

  removeSnapshot(snapshot) { return this.notImplemented('removeSnapshot'); }
  // Without interrupting the workspace
  updateResources(projectId, { memoryLimit, cpuCores }) { return this.notImplemented('updateResources'); }

  // For what updateResources() cannot change; keeps the files.
  // Resolves { status }
  rebuildWorkspace(projectId, { memoryLimit, cpuCores, shmSize }) { return this.notImplemented('rebuildWorkspace'); }

  // On server start: finishes or undoes snapshots and rebuilds that a restart
  // interrupted
  recoverInterrupted() { return this.notImplemented('recoverInterrupted'); }

  // { ncpu, memTotal, diskQuota }, null where unknown
  getHostCapabilities() { return this.notImplemented('getHostCapabilities'); }

  // Runs a command (no shell) in a platform service: 'nginx', 'squid' or
  // 'mitmproxy'. Resolves { stdout, stderr, exitCode }; rejects with code
  // SERVICE_NOT_FOUND if it does not run
  execInService(service, argv) { return this.notImplemented('execInService'); }

  hasService(service) { return this.notImplemented('hasService'); }
  // Fixed address for a proxied workspace: squid and mitmproxy know a
  // workspace only by its address
  allocateProxyIp(proxyMode, taken) { return this.notImplemented('allocateProxyIp'); }

  getProxyNetworkInfo(proxyMode) { return this.notImplemented('getProxyNetworkInfo'); }
  ipInSubnet(ip, subnet) { return this.notImplemented('ipInSubnet'); }
  getCurrentProxyIp(projectId, proxyMode) { return this.notImplemented('getCurrentProxyIp'); }
  getWorkspaceIPAddress(projectId) { return this.notImplemented('getWorkspaceIPAddress'); }
  // On server start: moves workspaces to the network of their proxy mode
  migrateWorkspaceNetworks(projects) { return this.notImplemented('migrateWorkspaceNetworks'); }

  // [{ network, subnet, gateway }]: nginx denies the API to these
  getWorkspaceNetworkRanges() { return this.notImplemented('getWorkspaceNetworkRanges'); }

  // [{ network, gateway }]: where a reverse proxy on the host comes from
  getHostGateways() { return this.notImplemented('getHostGateways'); }

  notImplemented(method) {
    throw new Error(`${this.constructor.name} does not implement ${method}()`);
  }

  // --- Independent of the backend ---

  workspaceUrl(projectId) {
    return `${this.protocol}://${projectId}.${this.baseDomain}${this.basePort !== '80' ? ':' + this.basePort : ''}/`;
  }

  // Environment and command of a workspace: { env: ['KEY=value', ...], command: [...] }
  workspaceProcess(projectId, {
    projectType,
    passwordProtected = false,
    password = null,
    proxyMode = 'none',
    gitRepository = null,
    gitUrl = null,
    gitUsername = null,
    gitToken = null,
    forgejo = null
  }) {
    const useProxy = proxyMode !== 'none';
    const activeProxyHost = proxyMode === 'security' ? this.squidProxyHost : this.proxyHost;
    const hostSuffix = this.basePort !== '80' ? ':' + this.basePort : '';
    let authFlag = 'none'; // Default to no auth
    const envVars = [
      `PROJECT_TYPE=${projectType}`,
      `PROJECT_ID=${projectId}`,
      `VSCODE_PROXY_URI=${this.protocol}://${projectId}-{{port}}.${this.baseDomain}${hostSuffix}/`,
      `PROXY_DOMAIN=${projectId}.${this.baseDomain}${hostSuffix}`
    ];

    // Add proxy environment variables if THIS workspace uses proxy
    if (useProxy) {
      // Uppercase (used by some tools)
      envVars.push(`HTTP_PROXY=http://${activeProxyHost}`);
      envVars.push(`HTTPS_PROXY=http://${activeProxyHost}`);
      envVars.push(`NO_PROXY=localhost,127.0.0.1,forgejo`);
      // Lowercase (used by curl and many CLI tools)
      envVars.push(`http_proxy=http://${activeProxyHost}`);
      envVars.push(`https_proxy=http://${activeProxyHost}`);
      envVars.push(`no_proxy=localhost,127.0.0.1,forgejo`);
      // Tell Node.js to trust the proxy CA certificate
      envVars.push(`NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/squid-ca.crt`);
    }

    if (passwordProtected && password) {
      authFlag = 'password';
      envVars.push(`PASSWORD=${password}`);
    }

    // Git server: the workspace's own Forgejo user and token (never the
    // admin account). GIT_ADMIN_USER/GIT_ADMIN_PASSWORD carry the same values
    // for setup_local_remote in code-server images built before FORGEJO_*.
    if (process.env.ENABLE_GIT_SERVER === 'true') {
      const protocol = process.env.PROTOCOL || 'http';
      const baseDomain = process.env.BASE_DOMAIN || 'localhost';
      const basePort = process.env.BASE_PORT || '80';

      envVars.push(`GIT_SERVER_ENABLED=true`);
      envVars.push(`GIT_SERVER_URL=http://forgejo:3000`);
      if (forgejo && forgejo.user && forgejo.token) {
        envVars.push(`FORGEJO_USER=${forgejo.user}`);
        envVars.push(`FORGEJO_TOKEN=${forgejo.token}`);
        envVars.push(`GIT_ADMIN_USER=${forgejo.user}`);
        envVars.push(`GIT_ADMIN_PASSWORD=${forgejo.token}`);
      }

      // Build external Git server URL for display
      let externalGitUrl;
      if ((protocol === 'http' && basePort === '80') || (protocol === 'https' && basePort === '443')) {
        externalGitUrl = `${protocol}://${baseDomain}/git`;
      } else {
        externalGitUrl = `${protocol}://${baseDomain}:${basePort}/git`;
      }
      envVars.push(`GIT_SERVER_EXTERNAL_URL=${externalGitUrl}`);
    }

    // Add Git repository configuration to environment if available
    if (gitRepository) {
      envVars.push(`GIT_REPO_NAME=${gitRepository.name}`);
      envVars.push(`GIT_REMOTE_URL=${gitRepository.internalCloneUrl}`);
      envVars.push(`GIT_WEB_URL=${gitRepository.webUrl}`);
    }

    // Add Git clone configuration if available
    if (gitUrl) {
      envVars.push(`GIT_CLONE_URL=${gitUrl}`);
      if (gitUsername) {
        envVars.push(`GIT_USERNAME=${gitUsername}`);
      }
      if (gitToken) {
        envVars.push(`GIT_ACCESS_TOKEN=${gitToken}`);
      }
    }

    return {
      env: envVars,
      command: ['code-server', '--bind-addr', '0.0.0.0:8082', '--auth', authFlag, '--proxy-domain', `${projectId}.${this.baseDomain}${hostSuffix}`, '/workspace']
    };
  }

  // Shell commands that set up a new workspace, to be run one after another
  // in /workspace (each may fail without stopping the next)
  projectInitCommands(projectType, proxyMode = 'none') {
    const useProxy = proxyMode !== 'none';
    const activeProxyHost = proxyMode === 'security' ? this.squidProxyHost : this.proxyHost;
    const commands = [
      'git init',
      'git config user.name "XaresAICoder User"',
      'git config user.email "user@xaresaicoder.local"'
    ];

    // Configure sudo to preserve proxy environment variables when THIS workspace uses proxy.
    // NODE_EXTRA_CA_CERTS must be kept too: `sudo npm install -g` otherwise loses the
    // proxy CA trust and fails TLS verification against the MITM proxy, silently
    // falling back to stale cached packages. (update_ai_agents needs no sudo.)
    if (useProxy) {
      commands.push('echo "Defaults env_keep += \\"HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy NODE_EXTRA_CA_CERTS\\"" | sudo tee /etc/sudoers.d/proxy > /dev/null');
      commands.push('sudo chmod 440 /etc/sudoers.d/proxy');

      // Parse proxy host and port from activeProxyHost (format: "host:port")
      const [proxyHostName, proxyPort] = activeProxyHost.split(':');

      // Configure Maven to use proxy and official repositories only
      commands.push('mkdir -p ~/.m2');
      commands.push('cat > ~/.m2/settings.xml << "EOF"\n' +
        '<settings xmlns="http://maven.apache.org/SETTINGS/1.2.0"\n' +
        '          xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"\n' +
        '          xsi:schemaLocation="http://maven.apache.org/SETTINGS/1.2.0 \n' +
        '                              https://maven.apache.org/xsd/settings-1.2.0.xsd">\n' +
        '  <proxies>\n' +
        '    <proxy>\n' +
        '      <id>workspace-proxy</id>\n' +
        '      <active>true</active>\n' +
        '      <protocol>http</protocol>\n' +
        `      <host>${proxyHostName}</host>\n` +
        `      <port>${proxyPort}</port>\n` +
        '      <nonProxyHosts>localhost|127.0.0.1|forgejo</nonProxyHosts>\n' +
        '    </proxy>\n' +
        '  </proxies>\n' +
        '  <mirrors>\n' +
        '    <!-- Use official Maven Central only (whitelisted in proxy) -->\n' +
        '    <mirror>\n' +
        '      <id>maven-central</id>\n' +
        '      <mirrorOf>central</mirrorOf>\n' +
        '      <name>Maven Central</name>\n' +
        '      <url>https://repo.maven.apache.org/maven2</url>\n' +
        '    </mirror>\n' +
        '  </mirrors>\n' +
        '</settings>\n' +
        'EOF');

      // Configure Gradle to use proxy (gradle.properties)
      commands.push('mkdir -p ~/.gradle');
      commands.push('cat > ~/.gradle/gradle.properties << "EOF"\n' +
        `systemProp.http.proxyHost=${proxyHostName}\n` +
        `systemProp.http.proxyPort=${proxyPort}\n` +
        'systemProp.http.nonProxyHosts=localhost|127.0.0.1|forgejo\n' +
        `systemProp.https.proxyHost=${proxyHostName}\n` +
        `systemProp.https.proxyPort=${proxyPort}\n` +
        'systemProp.https.nonProxyHosts=localhost|127.0.0.1|forgejo\n' +
        'EOF');

      // Configure npm to trust proxy CA certificate (speeds up package installs)
      commands.push('npm config set cafile /usr/local/share/ca-certificates/squid-ca.crt');

      // Configure Gradle to use official repositories only (init.gradle)
      commands.push('cat > ~/.gradle/init.gradle << "EOF"\n' +
        '// Global Gradle configuration: Use official repositories only (whitelisted in proxy)\n' +
        'allprojects {\n' +
        '    buildscript {\n' +
        '        repositories {\n' +
        '            // Remove any configured repositories and use only whitelisted ones\n' +
        '            clear()\n' +
        '            mavenCentral()  // Official Maven Central\n' +
        '            google()        // Official Google Maven\n' +
        '        }\n' +
        '    }\n' +
        '    repositories {\n' +
        '        // Remove any configured repositories and use only whitelisted ones\n' +
        '        clear()\n' +
        '        mavenCentral()  // Official Maven Central\n' +
        '        google()        // Official Google Maven\n' +
        '    }\n' +
        '}\n' +
        'EOF');
    }

    // Add Git remote configuration if repository was created (only when NOT cloning)
    // For git-clone with createGitRepo, we'll set up remotes after cloning
    commands.push('if [ -n "$GIT_REPO_NAME" ] && [ -n "$GIT_REMOTE_URL" ] && [ -z "$GIT_CLONE_URL" ]; then echo "Configuring Git remote for repository: $GIT_REPO_NAME"; git remote add origin "$GIT_REMOTE_URL"; git branch -M main; fi');

    if (projectType === 'empty' || projectType === 'python-flask' || projectType === 'node-react' || projectType === 'java-spring') {
      console.log(`Adding empty project setup commands (legacy type: ${projectType})`);
      commands.push('setup_empty_project');
      // Note: Legacy template types (python-flask, node-react, java-spring) now default to empty project
    } else if (projectType === 'git-clone') {
      console.log('Adding Git repository cloning commands');
      // Create a single comprehensive command for Git cloning to avoid bash syntax issues
      const gitCloneScript = `
if [ -n "$GIT_CLONE_URL" ]; then
  echo "Cloning Git repository: $GIT_CLONE_URL"

  # Clean workspace completely (git clone needs empty directory)
  find /workspace -mindepth 1 -delete 2>/dev/null || true

  # For public repositories: simple clone without authentication
  # For private repositories: embed credentials in URL only if provided
  if [ -n "$GIT_ACCESS_TOKEN" ] && [ -n "$GIT_USERNAME" ]; then
    # Private repository with username and token
    PROTOCOL=$(echo "$GIT_CLONE_URL" | sed 's|://.*||')
    URL_WITHOUT_PROTOCOL=$(echo "$GIT_CLONE_URL" | sed 's|^[^:]*://||')
    CLONE_URL="\${PROTOCOL}://\${GIT_USERNAME}:\${GIT_ACCESS_TOKEN}@\${URL_WITHOUT_PROTOCOL}"
    echo "Cloning private repository with authentication for $GIT_USERNAME"
  elif [ -n "$GIT_ACCESS_TOKEN" ]; then
    # Private repository with token only
    PROTOCOL=$(echo "$GIT_CLONE_URL" | sed 's|://.*||')
    URL_WITHOUT_PROTOCOL=$(echo "$GIT_CLONE_URL" | sed 's|^[^:]*://||')
    CLONE_URL="\${PROTOCOL}://\${GIT_ACCESS_TOKEN}@\${URL_WITHOUT_PROTOCOL}"
    echo "Cloning private repository with token authentication"
  else
    # Public repository - use URL as-is
    CLONE_URL="$GIT_CLONE_URL"
    echo "Cloning public repository (no authentication required)"
  fi

  # Clone directly into workspace directory
  if git clone "\$CLONE_URL" /workspace; then
    cd /workspace
    echo "✅ Repository cloned successfully to /workspace"

    # Configure Git user for this repository
    git config user.name "XaresAICoder User"
    git config user.email "user@xaresaicoder.local"

    # Set up dual remotes if local Forgejo repository was also created
    if [ -n "$GIT_REPO_NAME" ] && [ -n "$GIT_REMOTE_URL" ]; then
      echo "🔀 Setting up dual remotes (local Forgejo + external repo)"

      # Rename cloned 'origin' to 'github' for external repo
      if git remote rename origin github 2>/dev/null; then
        echo "✅ External repo configured as 'github' remote"
      fi

      # Add local Forgejo as 'origin' (main remote)
      if git remote add origin "$GIT_REMOTE_URL" 2>/dev/null; then
        echo "✅ Local Forgejo configured as 'origin' remote"

        # Push all branches to local Forgejo
        if git push -u origin --all 2>/dev/null; then
          echo "✅ Pushed branches to local Forgejo"
        fi

        # Push tags if any exist
        if [ -n "$(git tag)" ]; then
          git push origin --tags 2>/dev/null && echo "✅ Pushed tags to local Forgejo"
        fi

        echo "📋 Git remotes configured:"
        git remote -v | sed -E 's#(://)[^/@[:space:]]+@#\\1***@#'
      else
        echo "⚠️  Failed to add local Forgejo remote"
      fi
    else
      # Only set up persistent credentials for private repositories (single remote mode)
      if [ -n "$GIT_ACCESS_TOKEN" ]; then
        git remote set-url origin "\$CLONE_URL"
        echo "✅ Remote URL configured with credentials for future git operations"
      fi
    fi

    echo "Repository contents:"
    git status --short || true
  else
    echo "❌ Failed to clone repository: $GIT_CLONE_URL"
    echo "The workspace will start with an empty project instead."
  fi
fi`.trim();
      commands.push(gitCloneScript);
    }

    // Note: No automatic push - template files are not committed
    // Users can commit and push their initial files when ready
    return commands;
  }

  // Contents of ~/.config/code-server/config.yaml and ~/.code-server-auth
  // (read by the image's entrypoint) for a password, null = no password
  passwordFiles(password) {
    // Build new code-server config.yaml content
    // Password is single-quoted in YAML; internal single quotes are escaped by doubling ('')
    const yamlPassword = password ? password.replace(/'/g, "''") : '';
    const configContent = password
      ? `bind-addr: 0.0.0.0:8082\nauth: password\npassword: '${yamlPassword}'\ncert: false\ndisable-telemetry: true\ndisable-update-check: true\n`
      : `bind-addr: 0.0.0.0:8082\nauth: none\ncert: false\ndisable-telemetry: true\ndisable-update-check: true\n`;

    // Build the entrypoint auth override file content (secondary mechanism)
    let overrideContent;
    if (password) {
      const escapedPassword = password.replace(/'/g, "'\\''");
      overrideContent = `AUTH_FLAG=password\nexport PASSWORD='${escapedPassword}'\n`;
    } else {
      overrideContent = `AUTH_FLAG=none\nunset PASSWORD\n`;
    }
    return { configContent, overrideContent };
  }

  // Remotes of /workspace that point to the platform's Forgejo:
  // [{ name, owner, repo }] (credentials are not returned)
  async listForgejoRemotes(projectId) {
    const { exitCode, output } = await this.execInWorkspace(projectId,
      'git -C /workspace rev-parse --git-dir >/dev/null 2>&1 || exit 0; git -C /workspace remote -v');
    if (exitCode !== 0) return [];
    const remotes = new Map();
    for (const line of output.split('\n')) {
      const m = /^(\S+)\s+https?:\/\/(?:[^@\s]+@)?forgejo:3000\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\s+\((?:fetch|push)\)$/.exec(line.trim());
      if (m) remotes.set(m[1], { name: m[1], owner: m[2], repo: m[3] });
    }
    return [...remotes.values()];
  }

  async setGitRemote(projectId, name, url) {
    const { exitCode, output } = await this.execInWorkspace(projectId,
      'git -C /workspace remote set-url "$1" "$2" 2>/dev/null || git -C /workspace remote add "$1" "$2"', [name, url]);
    if (exitCode !== 0) throw new Error(`Setting remote ${name} failed: ${output}`);
  }

  // Points origin at the clone's own repository and pushes all branches and
  // tags (nothing to push without commits). Returns false and logs why if
  // that fails.
  async pushToOwnRepo(projectId, url) {
    const { exitCode, output } = await this.execInWorkspace(projectId, [
      'cd /workspace 2>/dev/null && git rev-parse --git-dir >/dev/null 2>&1 || git init -q -b main /workspace || exit 3',
      'cd /workspace',
      'git remote set-url origin "$1" 2>/dev/null || git remote add origin "$1" || exit 4',
      'git rev-parse --verify HEAD >/dev/null 2>&1 || { echo "no commits to push"; exit 0; }',
      'git push -u origin --all 2>&1 && git push origin --tags 2>&1'
    ].join('\n'), [url]);
    if (exitCode !== 0) {
      console.warn(`Pushing workspace-${projectId} to its own repository failed (${exitCode}): ${output.replace(/\/\/[^@\s]+@/g, '//***@')}`);
      return false;
    }
    return true;
  }

  // Sorted TCP ports from the contents of /proc/net/tcp and tcp6, without
  // code-server's own 8082 and ports bound only to loopback. Read from /proc
  // to avoid depending on ss/netstat in the workspace image.
  parseListeningPorts(output) {
    const ports = new Set();
    // /proc/net/tcp(6) line format (whitespace-separated):
    //   sl  local_address  rem_address  st  ...
    // local_address = HEX_IP:HEX_PORT; state 0A = TCP_LISTEN.
    for (const line of output.split('\n')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const local = parts[1];
      const state = parts[3];
      if (state !== '0A') continue; // LISTEN
      const colonIdx = local.lastIndexOf(':');
      if (colonIdx < 0) continue;
      const ipHex = local.slice(0, colonIdx);
      const portHex = local.slice(colonIdx + 1);
      const port = parseInt(portHex, 16);
      if (!Number.isInteger(port) || port <= 0 || port >= 65536) continue;
      if (port === 8082) continue;

      // Loopback in /proc/net/tcp is little-endian: 127.0.0.1 -> "0100007F"
      // /proc/net/tcp6 loopback is "00000000000000000000000001000000"
      if (ipHex.toUpperCase() === '0100007F') continue;
      if (ipHex === '00000000000000000000000001000000') continue;

      ports.add(port);
    }

    return Array.from(ports).sort((a, b) => a - b);
  }

  formatBytes(bytes) {
    if (bytes === 0) return '0 B';
    if (bytes < 1024) return bytes + ' B';

    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    const size = bytes / Math.pow(1024, i);

    // For sizes >= 1GB, show 1 decimal place
    // For sizes < 1GB, show appropriate precision
    if (i >= 3) {
      return size.toFixed(1) + ' ' + sizes[i];
    } else if (i >= 2) {
      return size.toFixed(size < 10 ? 1 : 0) + ' ' + sizes[i];
    } else {
      return Math.round(size) + ' ' + sizes[i];
    }
  }
}

module.exports = {
  WorkspaceRuntime,
  PLATFORM_ENV_KEYS,
  CODEX_SANDBOX_DEFAULT_SCRIPT,
  CLONE_CLEANUP_SCRIPT,
  MiB,
  GiB,
  sizeToBytes
};
