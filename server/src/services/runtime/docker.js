const Docker = require('dockerode');
const { WorkspaceRuntime, PLATFORM_ENV_KEYS, CODEX_SANDBOX_DEFAULT_SCRIPT, CLONE_CLEANUP_SCRIPT, MiB, GiB, sizeToBytes } = require('./base');

// Platform services that execInService() can reach
const SERVICES = {
  nginx: { label: 'nginx', name: process.env.NGINX_CONTAINER_NAME || 'xaresaicoder-nginx' },
  squid: { label: 'Squid proxy', match: 'squid-proxy' },
  mitmproxy: { label: 'mitmproxy', match: 'mitmproxy-logger' }
};

// Directories of a workspace that live on volumes: volume suffix -> path
const VOLUME_PATHS = { files: '/workspace', home: '/home/coder' };
// On the volumes; the value is the project id
const WORKSPACE_LABEL = 'xares-aicoder.workspace';
// Name of the helper container that prepares a clone snapshot. Not a label:
// a commit passes labels on to the image, and so to every clone.
const SNAPSHOT_HELPER_PREFIX = 'snapshot-helper-';

// Runs before CLONE_CLEANUP_SCRIPT when the source has volumes (mounted under
// /mnt/source): a commit leaves volumes out, so the image still has its own
// files at these paths.
const COPY_VOLUMES_SCRIPT = `
for pair in files:/workspace home:/home/coder; do
  from="/mnt/source/\${pair%%:*}"; to="\${pair#*:}"
  [ -d "$from" ] || continue
  find "$to" -mindepth 1 -delete && cp -a "$from/." "$to/" || { echo "copying $to failed"; exit 1; }
done
`;

// IPv4 address <-> number. Arithmetic instead of bit operators, which work on
// signed 32-bit integers.
function ipv4ToInt(ip) {
  return ip.split('.').reduce((n, octet) => n * 256 + Number(octet), 0);
}
function intToIpv4(n) {
  return [16777216, 65536, 256, 1].map(d => Math.floor(n / d) % 256).join('.');
}
// '172.30.0.0/16' -> { base, size }, or null for anything but IPv4 CIDR
function parseIpv4Cidr(cidr) {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(cidr || '');
  if (!m || Number(m[2]) > 30) return null;
  const size = 2 ** (32 - Number(m[2]));
  return { base: ipv4ToInt(m[1]) - (ipv4ToInt(m[1]) % size), size };
}

// Workspaces as containers of one Docker host. See base.js for the contract.
class DockerRuntime extends WorkspaceRuntime {
  constructor() {
    super();
    this.docker = new Docker();
    // External persistent network name (no Docker Compose prefix)
    this.network = process.env.DOCKER_NETWORK || 'xares-aicoder-network';
    this.activeContainers = new Map();
    // Docker image configuration
    this.codeServerImage = process.env.CODESERVER_IMAGE || 'xares-aicoder-codeserver:latest';
    // Internal networks for proxied workspaces (compose prefixed): one per
    // proxy, so Security Proxy workspaces cannot reach the unrestricted mitmproxy
    this.proxyNetwork = process.env.PROXY_NETWORK || 'xaresaicoder_xares-internal'; // LLM Logging Proxy
    this.securityNetwork = process.env.SECURITY_PROXY_NETWORK || 'xaresaicoder_xares-security'; // Security Proxy
    this.loggingDnsIp = process.env.DNSMASQ_IP || '172.30.0.2'; // dnsmasq on each internal network
    this.securityDnsIp = process.env.SECURITY_DNSMASQ_IP || '172.31.255.254';
    this.nginxContainerName = SERVICES.nginx.name;
    // 'default' = Docker's default seccomp profile; 'unconfined' only if some
    // tool really needs syscalls the default profile blocks
    this.seccompMode = process.env.WORKSPACE_SECCOMP === 'unconfined' ? 'unconfined' : 'default';
    // Limit (e.g. '20G') for the writable layer and for each volume of a
    // workspace; only enforceable on overlay2 backed by xfs with project
    // quotas (see getHostCapabilities)
    this.diskLimit = (process.env.WORKSPACE_DISK_LIMIT || '').trim();
    // Docker log rotation, same values as the compose services
    this.logConfig = {
      Type: 'json-file',
      Config: {
        'max-size': process.env.LOG_MAX_SIZE || '10m',
        'max-file': process.env.LOG_MAX_FILE || '3'
      }
    };
    this.hostCapabilities = null;
    // Workspaces paused for a snapshot: projectId -> { count, ready, ending }
    this.pauses = new Map();
    // Sizes of all volumes, read at most every 30 s: { at, sizes: Promise<Map> }
    this.volumeSizeCache = null;
    // Security and isolation configuration
    this.securityConfig = {
      pidsLimit: parseInt(process.env.CONTAINER_PIDS_LIMIT) || 2048,
      maxFileDescriptors: parseInt(process.env.CONTAINER_MAX_FDS) || 4096,
      maxFileDescriptorsHard: parseInt(process.env.CONTAINER_MAX_FDS_HARD) || 8192,
      maxProcessesPerUser: parseInt(process.env.CONTAINER_MAX_PROCS) || 2048,
      maxProcessesPerUserHard: parseInt(process.env.CONTAINER_MAX_PROCS_HARD) || 4096
    };
  }

  // Docker network a workspace belongs on, by proxy mode
  networkForProxyMode(proxyMode) {
    if (proxyMode === 'security') return this.securityNetwork;
    if (proxyMode === 'logging') return this.proxyNetwork;
    return this.network;
  }

  // Every network the platform attaches workspaces to
  workspaceNetworks() {
    return [this.network, this.proxyNetwork, this.securityNetwork];
  }

  endpointConfig(containerName, fixedIp = null) {
    return {
      Aliases: [containerName],
      ...(fixedIp && { IPAMConfig: { IPv4Address: fixedIp } })
    };
  }

  // IPv4 subnet of the network for a proxy mode, plus the addresses in use
  async getProxyNetworkInfo(proxyMode) {
    const name = this.networkForProxyMode(proxyMode);
    let info;
    try {
      info = await this.docker.getNetwork(name).inspect();
    } catch (error) {
      if (error.statusCode === 404) {
        throw new Error(`Network '${name}' does not exist. Run ./deploy.sh first.`);
      }
      throw error;
    }
    const cfg = ((info.IPAM && info.IPAM.Config) || []).find(c => parseIpv4Cidr(c.Subnet));
    if (!cfg) throw new Error(`Network '${name}' has no IPv4 subnet`);
    const used = new Set([this.loggingDnsIp, this.securityDnsIp]);
    for (const c of Object.values(info.Containers || {})) {
      if (c.IPv4Address) used.add(c.IPv4Address.split('/')[0]);
    }
    return { name, subnet: cfg.Subnet, range: parseIpv4Cidr(cfg.Subnet), used };
  }

  ipInSubnet(ip, subnet) {
    const range = parseIpv4Cidr(subnet);
    if (!range || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip || '')) return false;
    const n = ipv4ToInt(ip);
    return n > range.base && n < range.base + range.size - 1;
  }

  // Picks a fixed address for a proxied workspace. mitmproxy and squid know a
  // workspace only by its client IP; with Docker's dynamic addresses a
  // restarted workspace could come back under another IP and lose its
  // captures, or see those of another workspace. Fixed addresses come from
  // the upper half of the subnet because Docker hands out dynamic ones
  // (infrastructure containers) from the bottom. `taken` holds the addresses
  // of all other projects, including stopped ones.
  async allocateProxyIp(proxyMode, taken = new Set()) {
    const { name, subnet, range, used } = await this.getProxyNetworkInfo(proxyMode);
    const last = range.base + range.size - 2;
    for (let n = range.base + range.size / 2; n <= last; n++) {
      if (n % 256 === 0 || n % 256 === 255) continue;
      const ip = intToIpv4(n);
      if (!used.has(ip) && !taken.has(ip)) return ip;
    }
    throw new Error(`No free fixed address left in network '${name}' (${subnet})`);
  }

  // Current address of a running workspace on the network of its proxy mode
  async getCurrentProxyIp(projectId, proxyMode) {
    try {
      const info = await this.docker.getContainer(`workspace-${projectId}`).inspect();
      const entry = (info.NetworkSettings.Networks || {})[this.networkForProxyMode(proxyMode)];
      return info.State.Running && entry && entry.IPAddress ? entry.IPAddress : null;
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  // Single source of truth for workspace container settings. Used by both
  // createWorkspace and createClone, so security and
  // resource settings cannot drift apart between the two paths.
  // Returns { containerName, spec } where spec is the
  // docker.createContainer() payload.
  buildContainerSpec(projectId, {
    image,
    memoryLimit = '2g',
    cpuCores = '2',
    shmSize = '64m',
    proxyMode = 'none',
    sudoEnabled = this.workspaceSudoEnabled,
    proxyIp = null,
    hostCapabilities = { ncpu: null, memTotal: null, diskQuota: false },
    volumes = false,
    ...setup
  }) {
    const containerName = `workspace-${projectId}`;
    const useProxy = proxyMode !== 'none';
    const { env: envVars, command } = this.workspaceProcess(projectId, { ...setup, proxyMode });

    // Add GPU environment variables only if GPU is enabled
    const enableGpu = process.env.ENABLE_GPU === 'true';
    if (enableGpu) {
      envVars.push('NVIDIA_VISIBLE_DEVICES=all');
      envVars.push('NVIDIA_DRIVER_CAPABILITIES=compute,utility');
    }

    const workspaceNetwork = this.networkForProxyMode(proxyMode);

    const spec = {
      Image: image,
      name: containerName,
      Env: envVars,
      ExposedPorts: {
        '8082/tcp': {}, // code-server
        '3000/tcp': {}, // Node.js apps
        '5000/tcp': {}, // Flask/Python apps
        '8000/tcp': {}, // Django/other Python apps
        '8080/tcp': {}, // Spring Boot apps
        '4200/tcp': {}, // Angular
        '3001/tcp': {}, // React dev server alt
        '9000/tcp': {}  // Various apps
      },
      HostConfig: {
        Memory: this.parseMemoryLimit(memoryLimit),
        // Hard CPU limit (CpuShares was only a relative weight under contention)
        NanoCpus: this.cpuCoresToNanoCpus(cpuCores, hostCapabilities.ncpu),
        // /dev/shm (tmpfs, counts toward Memory); MPI puts its buffers there
        ShmSize: this.parseShmSize(shmSize),
        NetworkMode: workspaceNetwork,
        PidMode: '', // Isolated PID namespace (default, but explicit for security)
        IpcMode: 'private', // Isolated IPC namespace (prevents container communication via shared memory)
        PidsLimit: this.securityConfig.pidsLimit, // Limit max processes (prevents fork bombs)
        // Run docker-init (tini) as PID 1 so orphaned processes get reaped.
        // code-server is a node process and does not call waitpid() for
        // children it did not spawn itself, so every orphaned grandchild --
        // AI tool helpers, headless browsers, dev servers -- stays behind as a
        // zombie. Those consume PID slots and count against PidsLimit; long
        // running workspaces accumulate dozens of them.
        Init: true,
        SecurityOpt: [
          // Without sudo, block privilege escalation (setuid binaries) entirely
          ...(sudoEnabled ? [] : ['no-new-privileges:true']),
          // Docker's default seccomp profile unless explicitly configured otherwise
          ...(this.seccompMode === 'unconfined' ? ['seccomp=unconfined'] : [])
        ],
        // Files on volumes: Docker creates them with the container and fills
        // them with what the image has at these paths
        ...(volumes && { Mounts: this.workspaceMounts(projectId, hostCapabilities) }),
        // Limit the container's writable layer where the host supports it
        ...(this.diskLimit && hostCapabilities.diskQuota && {
          StorageOpt: { size: this.diskLimit }
        }),
        // Drop all capabilities, then add back only what's needed for development
        CapDrop: ['ALL'],
        CapAdd: [
          'CHOWN',           // Change file ownership
          'DAC_OVERRIDE',    // Bypass file permission checks (needed for some dev tools)
          'FOWNER',          // Bypass permission checks on file operations
          'SETGID',          // Set GID (needed for some installers)
          'SETUID',          // Set UID (needed for some installers)
          'NET_BIND_SERVICE', // Bind to ports < 1024 (useful for web servers)
          'AUDIT_WRITE'      // Write to audit logs (suppresses sudo audit warnings)
        ],
        // Resource limits to prevent abuse
        // Note: nproc (RLIMIT_NPROC) is NOT used here because it counts threads per-UID
        // system-wide across ALL containers sharing UID 1000, causing cross-container
        // interference. Per-container process isolation is handled by PidsLimit (cgroup).
        Ulimits: [
          { Name: 'nofile', Soft: this.securityConfig.maxFileDescriptors, Hard: this.securityConfig.maxFileDescriptorsHard }
        ],
        RestartPolicy: {
          Name: 'unless-stopped'
        },
        LogConfig: this.logConfig,
        // dnsmasq on the workspace's internal network (no route to public DNS)
        ...(useProxy && {
          Dns: [proxyMode === 'security' ? this.securityDnsIp : this.loggingDnsIp]
        }),
        // Only request GPU access if GPU is enabled
        ...(enableGpu && {
          DeviceRequests: [{
            Driver: '',
            Count: -1, // Request all available GPUs
            Capabilities: [['gpu']]
          }]
        })
      },
      NetworkingConfig: {
        EndpointsConfig: {
          [workspaceNetwork]: this.endpointConfig(containerName, useProxy ? proxyIp : null)
        }
      },
      // Explicit, because snapshots imported via export/import lose the image's USER
      User: 'coder',
      WorkingDir: '/workspace',
      Cmd: command
    };

    return { containerName, spec };
  }

  volumeName(projectId, kind) {
    return `workspace-${projectId}-${kind}`;
  }

  workspaceMounts(projectId, hostCapabilities) {
    const limited = this.diskLimit && hostCapabilities.diskQuota;
    return Object.entries(VOLUME_PATHS).map(([kind, path]) => ({
      Type: 'volume',
      Source: this.volumeName(projectId, kind),
      Target: path,
      VolumeOptions: {
        Labels: { [WORKSPACE_LABEL]: projectId },
        ...(limited && { DriverConfig: { Name: 'local', Options: { size: this.diskLimit } } })
      }
    }));
  }

  // The volumes a container has at the paths of VOLUME_PATHS (none for clones
  // and for workspaces from before the volumes): [{ kind, name }]
  volumesOf(containerInfo) {
    return Object.entries(VOLUME_PATHS).flatMap(([kind, path]) => {
      const mount = (containerInfo.Mounts || []).find(m => m.Type === 'volume' && m.Destination === path);
      return mount ? [{ kind, name: mount.Name }] : [];
    });
  }

  async hasVolumes(projectId) {
    for (const kind of Object.keys(VOLUME_PATHS)) {
      try {
        await this.docker.getVolume(this.volumeName(projectId, kind)).inspect();
        return true;
      } catch (error) {
        if (error.statusCode !== 404) throw error;
      }
    }
    return false;
  }

  // Deletes the workspace's files
  async removeVolumes(projectId) {
    for (const kind of Object.keys(VOLUME_PATHS)) {
      try {
        await this.docker.getVolume(this.volumeName(projectId, kind)).remove();
      } catch (error) {
        if (error.statusCode !== 404) throw error;
      }
    }
  }

  async createWorkspace(projectId, projectType, options = {}) {
    try {
      const containerName = `workspace-${projectId}`;

      // Build the code-server image if it doesn't exist
      await this.ensureCodeServerImage();

      const { proxyMode = 'none' } = options;
      const { spec } = this.buildContainerSpec(projectId, {
        ...options,
        image: this.codeServerImage,
        projectType,
        volumes: true,
        hostCapabilities: await this.getHostCapabilities()
      });
      const container = await this.docker.createContainer(spec);

      await container.start();
      console.log(`Container ${containerName} started`);

      // Docker reuses IPs: drop proxy logs left by a previous workspace at this
      // address before this one generates traffic (also keeps init domains).
      if (options.onStarted) await options.onStarted();

      // Wait for code-server to be ready first
      await this.waitForWorkspaceReady(containerName);
      console.log(`Workspace ${containerName} is ready, now initializing project`);

      // Initialize git repository and project structure after container is ready
      await this.initializeProject(container, projectType, proxyMode);
      await this.ensureCodexSandboxDefault(container);
      console.log(`Initialization completed for ${containerName}`);

      this.activeContainers.set(projectId, {
        container,
        name: containerName,
        createdAt: new Date(),
        projectType
      });

      // Wait for DNS to propagate so nginx can resolve the container name
      await this.waitForDnsReady(containerName);

      return {
        projectId,
        containerName,
        workspaceUrl: this.workspaceUrl(projectId),
        status: 'running'
      };

    } catch (error) {
      console.error('Error creating workspace container:', error);
      throw new Error(`Failed to create workspace: ${error.message}`);
    }
  }

  async initializeProject(container, projectType, proxyMode = 'none') {
    console.log(`Starting project initialization for type: ${projectType}`);
    try {
      // Run commands as root but set proper ownership afterward
      for (const cmd of this.projectInitCommands(projectType, proxyMode)) {
        console.log(`Executing: ${cmd}`);
        const fullCmd = `source /home/coder/.bashrc && cd /workspace && ${cmd}`;
        
        const exec = await container.exec({
          Cmd: ['bash', '-c', fullCmd],
          AttachStdout: true,
          AttachStderr: true,
          Env: ['HOME=/home/coder', 'USER=coder'] // Git env vars are already in container env
        });
        
        const stream = await exec.start();
        const output = await this.streamToString(stream);
        console.log(`Command output: ${output.trim()}`);
      }
      
      // Fix ownership of created files
      const chownExec = await container.exec({
        Cmd: ['chown', '-R', 'coder:coder', '/workspace'],
        AttachStdout: true,
        AttachStderr: true
      });
      await chownExec.start();
      console.log('Project initialization completed successfully');
    } catch (error) {
      console.error('Error initializing project:', error);
      // Don't throw here, as the container is already created
    }
  }

  // Workspaces from older images (and clones or rebuilds of them) check every
  // extension separately and need up to 35 s; the synchronous start must still
  // answer before nginx gives up on /api/ (proxy_read_timeout 60 s).
  async waitForWorkspaceReady(containerName, maxWaitTime = 45000) {
    const startTime = Date.now();
    const checkInterval = 2000; // Check every 2 seconds

    console.log(`Waiting for workspace ${containerName} to be ready...`);

    while (Date.now() - startTime < maxWaitTime) {
      try {
        const container = this.docker.getContainer(containerName);
        
        // Simple approach: just check if we can execute curl successfully
        const exec = await container.exec({
          Cmd: ['/usr/bin/curl', '-s', '-o', '/dev/null', '-w', '%{http_code}', 'http://localhost:8082/', '--max-time', '3'],
          AttachStdout: true,
          AttachStderr: false
        });
        
        const stream = await exec.start({ hijack: true, stdin: false });
        const result = await this.streamToString(stream);
        
        console.log(`Health check result: "${result.trim()}"`);
        
        // Any valid HTTP response code means the server is responding
        const httpCode = result.trim();
        if (httpCode && (httpCode.includes('302') || httpCode.includes('200') || httpCode.match(/[2-5]\d{2}/))) {
          console.log(`Workspace ${containerName} is ready! (HTTP ${httpCode})`);
          return true;
        }
      } catch (error) {
        console.log(`Health check attempt failed: ${error.message}`);
      }

      // Wait before next check
      await new Promise(resolve => setTimeout(resolve, checkInterval));
    }

    console.warn(`Workspace ${containerName} not ready after ${maxWaitTime}ms, proceeding anyway`);
    return false;
  }

  // nginx resolves the workspace name through Docker's DNS when it proxies a
  // request. The API server shares no network with workspaces, so the lookup
  // runs inside the nginx container.
  async waitForDnsReady(containerName, maxWaitTime = 10000) {
    const nginx = this.docker.getContainer(this.nginxContainerName);
    const startTime = Date.now();
    while (Date.now() - startTime < maxWaitTime) {
      try {
        const exec = await nginx.exec({
          Cmd: ['getent', 'hosts', containerName],
          AttachStdout: true,
          AttachStderr: true
        });
        await this.streamToString(await exec.start({}));
        const { ExitCode } = await exec.inspect();
        if (ExitCode === 0) {
          console.log(`DNS resolved for ${containerName}`);
          return true;
        }
      } catch {
        // nginx not running (yet): retry until the deadline
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    console.warn(`DNS for ${containerName} not ready after ${maxWaitTime}ms, proceeding anyway`);
    return false;
  }

  async ensureCodeServerImage() {
    try {
      await this.docker.getImage(this.codeServerImage).inspect();
    } catch (error) {
      // Image doesn't exist, need to build it
      console.log(`Building code-server image: ${this.codeServerImage}...`);
      // In a real implementation, you would build from the Dockerfile
      // For now, we'll use the official code-server image as fallback
      throw new Error(`Code-server image not found: ${this.codeServerImage}. Please build the image first with: docker build -t ${this.codeServerImage} ./code-server`);
    }
  }

  // Map volume name -> bytes, with at least the given volumes if they exist.
  // Docker measures all volumes for one request, and the dashboard asks for
  // every workspace at once: one measurement for all, reused for 30 s.
  async volumeSizes(names) {
    const known = this.volumeSizeCache;
    if (known && Date.now() - known.at < 30000) {
      const sizes = await known.sizes;
      if (names.every(name => sizes.has(name))) return sizes;
    }
    // Another request may have started a new measurement meanwhile
    if (!this.volumeSizeCache || this.volumeSizeCache === known) {
      const entry = { at: Date.now(), sizes: this.measureVolumes() };
      this.volumeSizeCache = entry;
      entry.sizes.catch(() => { if (this.volumeSizeCache === entry) this.volumeSizeCache = null; });
    }
    return this.volumeSizeCache.sizes;
  }

  async measureVolumes() {
    // docker.df() has no type filter and would measure images and containers too
    const data = await new Promise((resolve, reject) => {
      this.docker.modem.dial({
        path: '/system/df?',
        method: 'GET',
        options: { type: 'volume' },
        statusCodes: { 200: true, 400: 'bad parameter', 500: 'server error' }
      }, (error, result) => (error ? reject(error) : resolve(result)));
    });
    // Size is -1 where Docker does not know it
    return new Map((data.Volumes || []).map(v => [v.Name, Math.max(0, (v.UsageData || {}).Size || 0)]));
  }

  // What the workspace adds to the disk: its writable layer (SizeRw) and its
  // volumes; the total includes the image, which workspaces share
  async getContainerDiskUsage(projectId) {
    const containerName = `workspace-${projectId}`;

    try {
      const info = await this.docker.getContainer(containerName).inspect({ size: true });
      const volumes = this.volumesOf(info);
      const sizes = volumes.length > 0 ? await this.volumeSizes(volumes.map(v => v.name)) : new Map();
      const volumeBytes = volumes.reduce((sum, v) => sum + (sizes.get(v.name) || 0), 0);
      const bytes = (info.SizeRw || 0) + volumeBytes;
      const totalBytes = (info.SizeRootFs || 0) + volumeBytes;
      return {
        bytes,
        totalBytes,
        readable: this.formatBytes(bytes),
        totalReadable: this.formatBytes(totalBytes)
      };
    } catch (error) {
      console.error(`Error getting disk usage for container ${containerName}:`, error.message);
      return {
        bytes: 0,
        totalBytes: 0,
        readable: 'Unknown',
        totalReadable: 'Unknown'
      };
    }
  }

  async getAllWorkspaceStatuses() {
    try {
      // Get all containers and filter manually (Docker filter syntax can be tricky)
      const containers = await this.docker.listContainers({
        all: true
      });

      const statusMap = new Map();

      containers.forEach(container => {
        const containerName = container.Names[0]?.replace(/^\//, '');

        // Only process workspace containers
        if (!containerName?.startsWith('workspace-')) {
          return;
        }

        const projectIdMatch = containerName.match(/^workspace-(.+)$/);

        if (projectIdMatch) {
          const projectId = projectIdMatch[1];
          const isRunning = container.State === 'running';
          const status = isRunning ? 'running' : 'stopped';

          statusMap.set(projectId, {
            projectId,
            status,
            workspaceUrl: this.workspaceUrl(projectId),
            createdAt: new Date(container.Created * 1000),
            projectType: 'unknown', // Will be preserved from stored data
            containerInfo: {
              running: isRunning,
              state: container.State,
              status: container.Status
            }
          });
        }
      });

      console.log(`Found ${statusMap.size} workspace containers`);
      return statusMap;
    } catch (error) {
      console.error('Error getting batch container statuses:', error);
      return new Map();
    }
  }

  async getWorkspaceStatus(projectId) {
    const containerName = `workspace-${projectId}`;

    try {
      // Try to get container by name from Docker API
      const container = this.docker.getContainer(containerName);
      const containerInfo = await container.inspect();
      const isRunning = containerInfo.State.Running;
      const status = isRunning ? 'running' : 'stopped';

      // Update our in-memory cache if container exists
      if (!this.activeContainers.has(projectId)) {
        this.activeContainers.set(projectId, {
          container: container,
          createdAt: new Date(containerInfo.Created),
          projectType: this.extractProjectTypeFromEnv(containerInfo.Config.Env)
        });
      }

      const workspace = this.activeContainers.get(projectId);

      // Get disk usage for the container only if enabled
      const diskUsage = this.showDiskUsage ? await this.getContainerDiskUsage(projectId) : null;

      return {
        projectId,
        status,
        workspaceUrl: this.workspaceUrl(projectId),
        createdAt: workspace.createdAt,
        projectType: workspace.projectType,
        diskUsage: diskUsage,
        containerInfo: {
          running: isRunning,
          startedAt: containerInfo.State.StartedAt,
          finishedAt: containerInfo.State.FinishedAt,
          exitCode: containerInfo.State.ExitCode
        }
      };
    } catch (error) {
      // Container doesn't exist; its files may still be there on the volumes
      if (error.statusCode === 404) {
        const filesKept = await this.hasVolumes(projectId).catch(() => true);
        return { status: 'not_found', filesKept };
      }
      console.error(`Error inspecting container for project ${projectId}:`, error);
      return { status: 'error', error: error.message };
    }
  }

  // Helper method to extract project type from container environment variables
  extractProjectTypeFromEnv(envArray) {
    const projectTypeVar = envArray.find(env => env.startsWith('PROJECT_TYPE='));
    return projectTypeVar ? projectTypeVar.split('=')[1] : 'unknown';
  }

  // Get workspace container IP address on its proxy network (for proxy logs filtering)
  async getWorkspaceIPAddress(projectId) {
    const containerName = `workspace-${projectId}`;

    try {
      const container = this.docker.getContainer(containerName);
      const inspectData = await container.inspect();

      const networks = inspectData.NetworkSettings.Networks || {};
      const proxyNetwork = networks[this.proxyNetwork] || networks[this.securityNetwork];

      return proxyNetwork ? proxyNetwork.IPAddress : null;
    } catch (error) {
      console.error(`Error getting IP address for project ${projectId}:`, error);
      return null;
    }
  }

  /**
   * Get projectId from container IP address (reverse lookup)
   * Used for mapping LLM conversation logs to projects
   */
  async getProjectIdFromIP(ipAddress) {
    try {
      const containers = await this.docker.listContainers({ all: true });

      for (const container of containers) {
        const containerName = container.Names[0]?.replace(/^\//, '');
        if (!containerName?.startsWith('workspace-')) continue;

        const projectIdMatch = containerName.match(/^workspace-(.+)$/);
        if (!projectIdMatch) continue;

        const projectId = projectIdMatch[1];
        const containerIP = await this.getWorkspaceIPAddress(projectId);

        if (containerIP === ipAddress) {
          return projectId;
        }
      }

      return null;
    } catch (error) {
      console.error(`Error mapping IP ${ipAddress} to projectId:`, error);
      return null;
    }
  }

  // { stdout, stderr } of a Docker exec stream (removes its 8-byte headers)
  readStream(stream) {
    return new Promise((resolve, reject) => {
      const stdout = [];
      const stderr = [];
      this.docker.modem.demuxStream(stream,
        { write: (chunk) => stdout.push(chunk) },
        { write: (chunk) => stderr.push(chunk) }
      );
      stream.on('end', () => resolve({
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8')
      }));
      stream.on('error', reject);
    });
  }

  async streamToString(stream) {
    return (await this.readStream(stream)).stdout;
  }

  // Container of a platform service, or null. nginx has a fixed name (with a
  // scan as fallback); the others are found among the running containers.
  async findServiceContainer(service) {
    const { name, match } = SERVICES[service];
    if (name) {
      const container = this.docker.getContainer(name);
      if (await container.inspect().then(() => true, () => false)) return container;
    }
    const containers = await this.docker.listContainers();
    const found = containers.find(c => (match
      ? c.Names.some(n => n.includes(match))
      : (c.Names || []).some(n => n.includes(service)) || (c.Image || '').includes(service)));
    return found ? this.docker.getContainer(found.Id) : null;
  }

  async hasService(service) {
    return (await this.findServiceContainer(service)) !== null;
  }

  async execInService(service, argv) {
    const container = await this.findServiceContainer(service);
    if (!container) {
      const error = new Error(`${SERVICES[service].label} container not found`);
      error.code = 'SERVICE_NOT_FOUND';
      throw error;
    }
    const exec = await container.exec({ Cmd: argv, AttachStdout: true, AttachStderr: true });
    const { stdout, stderr } = await this.readStream(await exec.start({}));
    // The output can end a moment before Docker knows the exit code
    let info = await exec.inspect();
    for (let i = 0; info.Running && i < 40; i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      info = await exec.inspect();
    }
    return { stdout, stderr, exitCode: info.ExitCode };
  }

  async startWorkspace(projectId, proxyMode = 'none', proxyIp = null) {
    const containerName = `workspace-${projectId}`;

    try {
      // Try to get container by name from Docker API
      const container = this.docker.getContainer(containerName);
      const containerInfo = await container.inspect();

      if (containerInfo.State.Running) {
        return { success: true, message: 'Workspace is already running' };
      }

      // Reattach if its network was recreated, move it if it is on the wrong one
      try {
        await this.ensureWorkspaceNetwork(containerName, proxyMode, proxyIp);
      } catch (error) {
        throw new Error(`Network recovery failed: ${error.message}`);
      }

      await container.start();

      // Update our in-memory cache
      this.activeContainers.set(projectId, {
        container: container,
        name: containerName,
        createdAt: new Date(containerInfo.Created),
        projectType: this.extractProjectTypeFromEnv(containerInfo.Config.Env)
      });

      // Wait for workspace to be ready after starting
      await this.waitForWorkspaceReady(containerName);
      // Wait for DNS to propagate so nginx can resolve the container name
      await this.waitForDnsReady(containerName);

      return {
        success: true,
        message: 'Workspace started successfully',
        status: 'running'
      };
    } catch (error) {
      // Docker also answers 404 for a missing network, which is not this case
      if (error.statusCode === 404 && /no such container/i.test(error.message)) {
        throw new Error('Workspace container not found');
      }
      console.error(`Error starting workspace ${projectId}:`, error);
      throw new Error(`Failed to start workspace: ${error.message}`);
    }
  }

  // Create a minimal tar archive containing a single file (for putArchive API)
  createTarWithFile(filename, content) {
    const contentBuffer = Buffer.from(content, 'utf-8');
    const fileSize = contentBuffer.length;

    // Tar header is 512 bytes
    const header = Buffer.alloc(512, 0);

    // File name (first 100 bytes)
    header.write(filename, 0, Math.min(filename.length, 100), 'utf-8');

    // File mode: 0644
    header.write('0000644\0', 100, 8, 'utf-8');

    // Owner UID: 1000 (coder user)
    header.write('0001750\0', 108, 8, 'utf-8');

    // Group GID: 1000 (coder group)
    header.write('0001750\0', 116, 8, 'utf-8');

    // File size in octal
    header.write(fileSize.toString(8).padStart(11, '0') + '\0', 124, 12, 'utf-8');

    // Modification time
    const mtime = Math.floor(Date.now() / 1000);
    header.write(mtime.toString(8).padStart(11, '0') + '\0', 136, 12, 'utf-8');

    // Initialize checksum field with spaces (required for checksum calculation)
    header.write('        ', 148, 8, 'utf-8');

    // Type flag: '0' = regular file
    header.write('0', 156, 1, 'utf-8');

    // Calculate checksum (sum of all bytes in header, treating checksum field as spaces)
    let checksum = 0;
    for (let i = 0; i < 512; i++) {
      checksum += header[i];
    }
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf-8');

    // Pad content to 512-byte boundary
    const paddingSize = (512 - (fileSize % 512)) % 512;
    const contentPadding = Buffer.alloc(paddingSize, 0);

    // End-of-archive marker (two 512-byte blocks of zeros)
    const endMarker = Buffer.alloc(1024, 0);

    return Buffer.concat([header, contentBuffer, contentPadding, endMarker]);
  }

  // Update workspace password by updating the code-server config.yaml and the auth override file.
  // If password is null, removes password protection; otherwise sets/updates it.
  async updateWorkspacePassword(projectId, password) {
    const containerName = `workspace-${projectId}`;
    const configPath = '/home/coder/.config/code-server/config.yaml';
    const { configContent, overrideContent } = this.passwordFiles(password);

    try {
      const container = this.docker.getContainer(containerName);
      const containerInfo = await container.inspect();

      if (containerInfo.State.Running) {
        // Running container: update config.yaml and auth override file via exec, then stop+start
        // Both files are passed base64-encoded so no password content ever
        // reaches the shell (a heredoc could be terminated by the password).
        const b64Config = Buffer.from(configContent).toString('base64');
        const b64Override = Buffer.from(overrideContent).toString('base64');
        const writeCmd = [
          `echo '${b64Config}' | base64 -d > ${configPath}`,
          `echo '${b64Override}' | base64 -d > /home/coder/.code-server-auth`
        ].join(' && ');
        const exec = await container.exec({
          Cmd: ['bash', '-c', writeCmd],
          AttachStdout: true,
          AttachStderr: true
        });
        const stream = await exec.start();
        await this.streamToString(stream);

        // Stop and start the container so the new config takes effect
        await container.stop({ t: 10 });
        await container.start();

        // Wait for code-server to become ready
        await this.waitForWorkspaceReady(containerName);

        console.log(`Password updated for running container ${containerName}`);
        return { success: true, message: 'Password updated successfully' };
      } else {
        // Stopped container: write config.yaml and auth override file via putArchive
        const configTar = this.createTarWithFile('config.yaml', configContent);
        await container.putArchive(configTar, { path: '/home/coder/.config/code-server' });

        const authTar = this.createTarWithFile('.code-server-auth', overrideContent);
        await container.putArchive(authTar, { path: '/home/coder' });

        console.log(`Password config written to stopped container ${containerName}`);
        return { success: true, message: 'Password updated (will apply on next start)' };
      }

    } catch (error) {
      if (error.statusCode === 404) {
        console.log(`Container ${containerName} not found, password will apply on next creation`);
        return { success: true, message: 'Container not found, password stored for next start' };
      }
      console.error(`Error updating password for workspace ${projectId}:`, error);
      throw new Error(`Failed to update workspace password: ${error.message}`);
    }
  }

  /**
   * Commit a workspace container to a snapshot image (for createSnapshot, or
   * with another repo for rebuildWorkspace).
   * Works on both running and stopped containers.
   */
  async commitContainer(projectId, snapshotRepo = `clone-snapshot-${projectId}`) {
    const containerName = `workspace-${projectId}`;
    // Unique per clone batch: concurrent batches of the same source must not
    // share (and delete) each other's snapshot
    const snapshotTag = `raw-${Date.now()}`;
    const imageName = `${snapshotRepo}:${snapshotTag}`;

    const container = this.docker.getContainer(containerName);

    // Try docker commit first (faster, preserves layer history)
    try {
      await container.commit({
        repo: snapshotRepo,
        tag: snapshotTag,
        comment: `Snapshot of workspace ${projectId}`,
        pause: true
      });
      console.log(`Created snapshot image: ${imageName} from container ${containerName}`);
      return imageName;
    } catch (commitError) {
      // commit can fail when the parent image layers are no longer present
      // (e.g. after the base image was rebuilt). Fall back to export → import,
      // which captures the live container filesystem as a flat image.
      console.warn(`docker commit failed for ${containerName}, trying export/import fallback: ${commitError.message}`);
    }

    try {
      const tarStream = await new Promise((resolve, reject) => {
        container.export((err, stream) => {
          if (err) reject(err);
          else resolve(stream);
        });
      });
      await new Promise((resolve, reject) => {
        this.docker.importImage(tarStream, { repo: snapshotRepo, tag: snapshotTag }, (err, stream) => {
          if (err) return reject(err);
          stream.resume();
          stream.on('end', resolve);
          stream.on('error', reject);
        });
      });
      console.log(`Created snapshot image via export/import: ${imageName} from container ${containerName}`);
      return imageName;
    } catch (error) {
      console.error(`Error creating snapshot from container ${containerName}:`, error);
      throw new Error(`Failed to create snapshot: ${error.message}`);
    }
  }

  // See CODEX_SANDBOX_DEFAULT_SCRIPT. Only needed with the default seccomp
  // profile; non-fatal.
  async ensureCodexSandboxDefault(container) {
    if (this.seccompMode !== 'default') return;
    try {
      const exec = await container.exec({
        Cmd: ['sh', '-c', CODEX_SANDBOX_DEFAULT_SCRIPT],
        User: 'coder',
        Env: ['HOME=/home/coder'],
        AttachStdout: true,
        AttachStderr: true
      });
      await this.streamToString(await exec.start());
    } catch (error) {
      console.warn(`Could not set Codex sandbox default: ${error.message}`);
    }
  }

  /**
   * Remove the source workspace's credentials from a raw clone snapshot.
   * Runs CLONE_CLEANUP_SCRIPT once in a throwaway container (as root, no
   * network) and commits the result. The commit also restores the base
   * image's entrypoint/cmd/user, which an export/import snapshot would lack.
   * Files on volumes of the source are copied into the image first;
   * onFilesRead is called once the source is no longer needed.
   * Removes the raw snapshot; returns the sanitized image name.
   */
  async sanitizeSnapshot(rawImage, { keepAiLogins = false, volumes = [], onFilesRead = null } = {}) {
    const [repo] = rawImage.split(':');
    const sanitizedTag = `clean-${Date.now()}`;
    const sanitizedImage = `${repo}:${sanitizedTag}`;

    let base = {};
    try {
      base = (await this.docker.getImage(this.codeServerImage).inspect()).Config || {};
    } catch (e) {
      console.warn(`Could not inspect base image ${this.codeServerImage}: ${e.message}`);
    }

    const temp = await this.docker.createContainer({
      name: SNAPSHOT_HELPER_PREFIX + rawImage.replace(':', '-'),
      Image: rawImage,
      Entrypoint: ['/bin/sh', '-c'],
      Cmd: [(volumes.length > 0 ? COPY_VOLUMES_SCRIPT : '') + CLONE_CLEANUP_SCRIPT],
      User: 'root',
      Env: [`KEEP_AI_LOGINS=${keepAiLogins ? 1 : 0}`],
      HostConfig: {
        NetworkMode: 'none',
        ...(volumes.length > 0 && {
          // tmpfs: the mount points do not end up in the committed image
          Tmpfs: { '/mnt': '' },
          Mounts: volumes.map(v => ({
            Type: 'volume', Source: v.name, Target: `/mnt/source/${v.kind}`, ReadOnly: true
          }))
        })
      }
    });
    try {
      await temp.start();
      const { StatusCode } = await temp.wait();
      if (onFilesRead) await onFilesRead();
      const logs = (await temp.logs({ stdout: true, stderr: true })).toString('utf8');
      if (StatusCode !== 0 || !logs.includes('cleanup-done')) {
        throw new Error(`clone cleanup failed (exit ${StatusCode}): ${logs.slice(-500)}`);
      }
      // _query/_body: dockerode would otherwise send the options as query only
      await temp.commit({
        _query: { container: temp.id, repo, tag: sanitizedTag, comment: 'Sanitized clone snapshot' },
        _body: {
          Entrypoint: base.Entrypoint || ['/usr/local/bin/entrypoint.sh'],
          Cmd: base.Cmd || ['code-server', '--bind-addr', '0.0.0.0:8082', '--auth', 'none', '/workspace'],
          User: base.User || 'coder',
          WorkingDir: base.WorkingDir || '/workspace'
        }
      });
    } finally {
      await temp.remove({ force: true }).catch(() => {});
      await this.removeSnapshotImage(rawImage);
    }
    console.log(`Sanitized clone snapshot ${sanitizedImage} (AI logins ${keepAiLogins ? 'kept' : 'removed'})`);
    return sanitizedImage;
  }

  // Image name of a snapshot without the source workspace's credentials
  async createSnapshot(projectId, { keepAiLogins = false } = {}) {
    const info = await this.docker.getContainer(`workspace-${projectId}`).inspect();
    const volumes = this.volumesOf(info);
    // Without volumes the commit has all files and pauses the source itself
    const resume = volumes.length > 0 ? await this.pauseForSnapshot(projectId) : async () => {};
    try {
      const rawImage = await this.commitContainer(projectId);
      return await this.sanitizeSnapshot(rawImage, { keepAiLogins, volumes, onFilesRead: resume });
    } finally {
      await resume();
    }
  }

  // Pauses a running workspace so its files do not change while they are
  // copied. Snapshots of the same workspace at the same time share the pause:
  // the last one to finish ends it. Resolves the function that gives it up.
  async pauseForSnapshot(projectId) {
    const container = this.docker.getContainer(`workspace-${projectId}`);
    let pause = this.pauses.get(projectId);
    while (pause && pause.ending) {
      await pause.ending;
      pause = this.pauses.get(projectId);
    }
    if (!pause) {
      pause = {
        count: 0,
        ready: container.pause().catch(error => {
          // Not running: nothing changes the files
          if (error.statusCode !== 409) console.warn(`Could not pause workspace-${projectId}: ${error.message}`);
        })
      };
      this.pauses.set(projectId, pause);
    }
    pause.count++;
    await pause.ready;
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      if (--pause.count > 0) return;
      pause.ending = this.resumeContainer(container).finally(() => this.pauses.delete(projectId));
      await pause.ending;
    };
  }

  // Ends a pause; no error if the container was stopped or removed meanwhile
  async resumeContainer(container) {
    try {
      if ((await container.inspect()).State.Paused) await container.unpause();
    } catch (error) {
      if (error.statusCode !== 404) console.error(`Could not resume container ${container.id}: ${error.message}`);
    }
  }

  async removeSnapshot(imageName) {
    await this.removeSnapshotImage(imageName);
  }

  /**
   * Create a clone container from a committed snapshot image.
   * Similar to createWorkspace but uses the snapshot and skips project initialization.
   * No volumes: clones share the files of the snapshot image and only store
   * what they change, while volumes would hold a full copy per clone.
   */
  async createClone(projectId, snapshotImage, options = {}) {
    try {
      const containerName = `workspace-${projectId}`;

      const { spec } = this.buildContainerSpec(projectId, {
        ...options,
        image: snapshotImage,
        projectType: 'clone',
        hostCapabilities: await this.getHostCapabilities()
      });
      // The snapshot's image config still carries the source's environment;
      // container env only overrides keys it sets, so blank out the rest
      const setKeys = new Set(spec.Env.map(e => e.split('=')[0]));
      for (const key of PLATFORM_ENV_KEYS) {
        if (!setKeys.has(key)) spec.Env.push(`${key}=`);
      }
      const container = await this.docker.createContainer(spec);

      await container.start();
      console.log(`Clone container ${containerName} started`);

      // Docker reuses IPs: drop proxy logs left by a previous workspace at this address
      if (options.onStarted) await options.onStarted();

      // Wait for code-server to be ready (no project initialization needed — filesystem is cloned)
      await this.waitForWorkspaceReady(containerName);
      await this.ensureCodexSandboxDefault(container);
      console.log(`Clone workspace ${containerName} is ready`);

      this.activeContainers.set(projectId, {
        container,
        name: containerName,
        createdAt: new Date(),
        projectType: 'clone'
      });

      return {
        projectId,
        containerName,
        workspaceUrl: this.workspaceUrl(projectId),
        status: 'running'
      };

    } catch (error) {
      console.error('Error creating clone container:', error);
      throw new Error(`Failed to create clone: ${error.message}`);
    }
  }

  // Runs a bash script as the workspace user. Resolves { exitCode, output }.
  async execInWorkspace(projectId, script, args = []) {
    const container = this.docker.getContainer(`workspace-${projectId}`);
    const exec = await container.exec({
      Cmd: ['bash', '-c', script, 'bash', ...args],
      AttachStdout: true,
      AttachStderr: true,
      User: 'coder',
      WorkingDir: '/workspace',
      Env: ['HOME=/home/coder', 'USER=coder', 'GIT_TERMINAL_PROMPT=0']
    });
    const output = await this.streamToString(await exec.start({}));
    const { ExitCode } = await exec.inspect();
    return { exitCode: ExitCode, output: output.trim() };
  }

  /**
   * Remove a snapshot image created by commitContainer.
   */
  async removeSnapshotImage(imageName) {
    try {
      const image = this.docker.getImage(imageName);
      await image.remove({ force: true });
      console.log(`Removed snapshot image: ${imageName}`);
    } catch (error) {
      console.error(`Failed to remove snapshot image ${imageName}:`, error.message);
    }
  }

  // Memory and CPU of an existing container (running or stopped). Docker set
  // the swap limit to twice the memory at creation; it has to follow, or a
  // larger memory limit is refused.
  async updateResources(projectId, { memoryLimit, cpuCores }) {
    const memory = this.parseMemoryLimit(memoryLimit);
    const { ncpu } = await this.getHostCapabilities();
    await this.docker.getContainer(`workspace-${projectId}`).update({
      Memory: memory,
      MemorySwap: 2 * memory,
      NanoCpus: this.cpuCoresToNanoCpus(cpuCores, ncpu)
    });
  }

  /**
   * New container for a workspace with other resources, from a snapshot of
   * the old one: Docker cannot change ShmSize of an existing container, and
   * installed packages (without volumes all files) live in the container.
   * Volumes move to the new container. Keeps name, environment
   * (password, Forgejo token), network address and all other settings; the
   * workspace is stopped for it and started again if it was running. On
   * failure the old container comes back. Returns { status }.
   */
  async rebuildWorkspace(projectId, { memoryLimit, cpuCores, shmSize }) {
    const name = `workspace-${projectId}`;
    const info = await this.docker.getContainer(name).inspect();
    const old = this.docker.getContainer(info.Id);
    const wasRunning = info.State.Running;
    if (wasRunning) await this.stopWorkspace(projectId);

    const image = await this.commitContainer(projectId, `workspace-rebuild-${projectId}`);
    // Not "workspace-…": nothing that looks for workspace containers sees it
    await old.rename({ name: `rebuild-backup-${projectId}` });
    let created = null;
    try {
      const memory = this.parseMemoryLimit(memoryLimit);
      const network = info.HostConfig.NetworkMode;
      const endpoint = (info.NetworkSettings.Networks || {})[network] || {};
      const fixedIp = endpoint.IPAMConfig && endpoint.IPAMConfig.IPv4Address;
      const c = info.Config;
      created = await this.docker.createContainer({
        name,
        Image: image,
        // Explicit: an export/import snapshot has no image config
        Env: c.Env,
        Cmd: c.Cmd,
        Entrypoint: c.Entrypoint,
        User: c.User,
        WorkingDir: c.WorkingDir,
        ExposedPorts: c.ExposedPorts,
        Labels: c.Labels,
        HostConfig: {
          ...info.HostConfig,
          // The same volumes; Docker must not fill an emptied one from the image
          ...(info.HostConfig.Mounts && {
            Mounts: info.HostConfig.Mounts.map(m => (m.Type !== 'volume' ? m
              : { ...m, VolumeOptions: { ...m.VolumeOptions, NoCopy: true } }))
          }),
          Memory: memory,
          MemorySwap: 2 * memory,
          NanoCpus: this.cpuCoresToNanoCpus(cpuCores, (await this.getHostCapabilities()).ncpu),
          ShmSize: this.parseShmSize(shmSize)
        },
        NetworkingConfig: { EndpointsConfig: { [network]: this.endpointConfig(name, fixedIp || null) } }
      });
      if (wasRunning) {
        await created.start();
        // Runs in the background: wait longer than a start request, so the
        // workspace leaves "Rebuilding" only once code-server answers
        await this.waitForWorkspaceReady(name, 60000);
        await this.waitForDnsReady(name);
      }
    } catch (error) {
      console.error(`Rebuilding ${name} failed, restoring the old container:`, error.message);
      if (created) await created.remove({ force: true }).catch(() => {});
      await old.rename({ name });
      if (wasRunning) await old.start().catch(e => console.error(`Restarting ${name} failed: ${e.message}`));
      await this.removeSnapshotImage(image);
      throw new Error(`Rebuild failed: ${error.message}`);
    }

    await old.remove({ force: true });
    await this.removeRebuildImages(projectId, image);
    console.log(`Rebuilt ${name} from ${image} (memory ${memoryLimit}, ${cpuCores} cores, shm ${shmSize})`);
    return { status: wasRunning ? 'running' : 'stopped' };
  }

  // Snapshot tags of earlier rebuilds (all but `keep`); their layers stay as
  // long as the current snapshot builds on them
  async removeRebuildImages(projectId, keep = null) {
    const repo = `workspace-rebuild-${projectId}`;
    try {
      const images = await this.docker.listImages({ filters: { reference: [repo] } });
      for (const tag of images.flatMap(i => i.RepoTags || [])) {
        if (tag !== keep) await this.removeSnapshotImage(tag);
      }
    } catch (error) {
      console.warn(`Could not clean up snapshots of ${repo}: ${error.message}`);
    }
  }

  async recoverInterrupted() {
    await this.recoverInterruptedSnapshots().catch(error =>
      console.error('Checking for interrupted snapshots failed:', error.message));
    await this.recoverInterruptedRebuilds();
  }

  // A snapshot interrupted by a server restart leaves its helper container
  // (which holds on to the volumes) and the source paused. Nothing else on
  // the platform pauses workspaces.
  async recoverInterruptedSnapshots() {
    const helpers = await this.docker.listContainers({ all: true, filters: { name: [SNAPSHOT_HELPER_PREFIX] } });
    for (const c of helpers.filter(h => h.Names.some(n => n.startsWith(`/${SNAPSHOT_HELPER_PREFIX}`)))) {
      await this.docker.getContainer(c.Id).remove({ force: true }).catch(e =>
        console.warn(`Could not remove snapshot helper ${c.Id}: ${e.message}`));
      if (/^clone-snapshot-.*:raw-/.test(c.Image)) await this.removeSnapshotImage(c.Image);
    }
    const paused = await this.docker.listContainers({ filters: { status: ['paused'], name: ['workspace-'] } });
    for (const c of paused.filter(p => p.Names.some(n => n.startsWith('/workspace-')))) {
      await this.resumeContainer(this.docker.getContainer(c.Id));
      console.warn(`Resumed ${c.Names[0].replace(/^\//, '')} after an interrupted snapshot`);
    }
  }

  // A rebuild interrupted by a server restart leaves the old container as
  // rebuild-backup-<id>: it goes back under its name (a new container of an
  // unfinished rebuild is dropped; the stored settings match the old one)
  async recoverInterruptedRebuilds() {
    const leftovers = await this.docker.listContainers({ all: true, filters: { name: ['rebuild-backup-'] } });
    for (const c of leftovers) {
      const backupName = c.Names[0].replace(/^\//, '');
      const projectId = backupName.replace(/^rebuild-backup-/, '');
      const name = `workspace-${projectId}`;
      try {
        await this.docker.getContainer(name).remove({ force: true }).catch(e => {
          if (e.statusCode !== 404) throw e;
        });
        await this.docker.getContainer(c.Id).rename({ name });
        console.warn(`Restored ${name} after an interrupted rebuild`);
      } catch (error) {
        console.error(`Could not restore ${name} from ${backupName}: ${error.message}`);
      }
    }
  }

  async stopWorkspace(projectId) {
    const containerName = `workspace-${projectId}`;
    
    try {
      // Try to get container by name from Docker API
      const container = this.docker.getContainer(containerName);
      const containerInfo = await container.inspect();
      
      if (!containerInfo.State.Running) {
        return { success: true, message: 'Workspace is already stopped' };
      }

      await container.stop({ t: 10 }); // 10 second timeout
      
      // Update our in-memory cache
      this.activeContainers.set(projectId, {
        container: container,
        name: containerName,
        createdAt: new Date(containerInfo.Created),
        projectType: this.extractProjectTypeFromEnv(containerInfo.Config.Env)
      });
      
      return { 
        success: true, 
        message: 'Workspace stopped successfully',
        status: 'stopped'
      };
    } catch (error) {
      if (error.statusCode === 404) {
        throw new Error('Workspace container not found');
      }
      // Under heavy load Docker may give up waiting for the exit event
      // ("tried to kill container, but did not receive an exit event") while
      // the container stops anyway: look again before reporting a failure.
      if (await this.waitUntilStopped(containerName)) {
        console.warn(`Stopping workspace ${projectId} reported "${error.message}", but the container has stopped`);
        return { success: true, message: 'Workspace stopped successfully', status: 'stopped' };
      }
      console.error(`Error stopping workspace ${projectId}:`, error);
      throw new Error(`Failed to stop workspace: ${error.message}`);
    }
  }

  // True once the container no longer runs (checked every 2 s up to maxWait)
  async waitUntilStopped(containerName, maxWait = 30000) {
    const deadline = Date.now() + maxWait;
    for (;;) {
      try {
        const info = await this.docker.getContainer(containerName).inspect();
        if (!info.State.Running) return true;
      } catch (error) {
        if (error.statusCode === 404) return true;
      }
      if (Date.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }

  async removeWorkspace(projectId) {
    try {
      const container = this.docker.getContainer(`workspace-${projectId}`);
      const containerInfo = await container.inspect();

      if (containerInfo.State.Running) {
        await container.stop();
      }

      await container.remove();
    } catch (error) {
      // Container already doesn't exist: its volumes may
      if (error.statusCode !== 404) throw new Error(`Failed to stop workspace: ${error.message}`);
    }
    this.activeContainers.delete(projectId);
    await this.removeRebuildImages(projectId);
    try {
      await this.removeVolumes(projectId);
    } catch (error) {
      throw new Error(`Failed to delete the files of the workspace: ${error.message}`);
    }
    return { success: true };
  }

  // Network validation and recovery methods

  async ensureNetworkExists() {
    try {
      const network = this.docker.getNetwork(this.network);
      await network.inspect();
      return true;
    } catch (error) {
      if (error.statusCode === 404) {
        console.error(`Network '${this.network}' does not exist!`);
        console.error('Please run: ./setup-network.sh to create the required network');
        return false;
      }
      throw error;
    }
  }

  // Attaches a workspace container to the network of its proxy mode and
  // detaches it from the other workspace networks. Covers containers whose
  // network was removed and recreated by `docker compose down/up`, and
  // containers created before the proxy networks were split. Returns true
  // if anything changed.
  async ensureWorkspaceNetwork(containerName, proxyMode = 'none', proxyIp = null) {
    const required = this.networkForProxyMode(proxyMode);
    const fixedIp = proxyMode === 'none' ? null : proxyIp;
    const info = await this.docker.getContainer(containerName).inspect();
    const attached = { ...(info.NetworkSettings.Networks || {}) };
    let changed = false;

    let requiredId;
    try {
      requiredId = (await this.docker.getNetwork(required).inspect()).Id;
    } catch (error) {
      if (error.statusCode === 404) {
        throw new Error(`Network '${required}' does not exist. Run ./deploy.sh (or ./setup-network.sh) first.`);
      }
      throw error;
    }

    // A stopped container keeps the ID of a network that `docker compose
    // down/up` has since recreated under the same name, and Docker then
    // refuses to start it ("network ... not found"). Disconnecting by name
    // drops the stale entry so the container can be reattached.
    const entry = attached[required];
    if (entry && entry.NetworkID && entry.NetworkID !== requiredId) {
      await this.docker.getNetwork(required).disconnect({ Container: info.Id, Force: true });
      delete attached[required];
      console.log(`Dropped stale entry for recreated network ${required} from ${containerName}`);
    }

    // Pin the fixed address, otherwise Docker assigns a dynamic one on the
    // next start. A running workspace that already uses it keeps running
    // undisturbed and is pinned on its next start.
    const current = attached[required];
    let reattached = false;
    if (current && fixedIp) {
      const pinned = current.IPAMConfig && current.IPAMConfig.IPv4Address;
      if (pinned !== fixedIp && !(info.State.Running && current.IPAddress === fixedIp)) {
        await this.docker.getNetwork(required).disconnect({ Container: info.Id, Force: true });
        delete attached[required];
        reattached = true;
      }
    }

    if (!attached[required]) {
      try {
        await this.docker.getNetwork(required).connect({
          Container: info.Id,
          EndpointConfig: this.endpointConfig(containerName, fixedIp)
        });
      } catch (error) {
        // Address taken (running container): stay reachable, report it
        if (reattached) {
          await this.docker.getNetwork(required).connect({
            Container: info.Id,
            EndpointConfig: this.endpointConfig(containerName)
          }).catch(() => {});
        }
        throw new Error(`Could not attach ${containerName} to ${required}` +
          (fixedIp ? ` with address ${fixedIp}` : '') + `: ${error.message}`);
      }
      console.log(`Connected ${containerName} to network ${required}` + (fixedIp ? ` (${fixedIp})` : ''));
      changed = true;
    }

    for (const name of this.workspaceNetworks()) {
      if (name === required || !attached[name]) continue;
      try {
        await this.docker.getNetwork(name).disconnect({ Container: info.Id, Force: true });
      } catch (error) {
        // The network itself is gone: the entry cannot be removed by name
        if (error.statusCode !== 404) throw error;
        console.warn(`Could not disconnect ${containerName} from missing network ${name}`);
        continue;
      }
      console.log(`Disconnected ${containerName} from network ${name} (proxy mode: ${proxyMode})`);
      changed = true;
    }

    return changed;
  }

  // Runs ensureWorkspaceNetwork for every known workspace on server start.
  // Failures are logged per workspace; startWorkspace retries them.
  async migrateWorkspaceNetworks(projects) {
    let moved = 0;
    for (const project of projects) {
      const containerName = `workspace-${project.projectId}`;
      try {
        if (await this.ensureWorkspaceNetwork(containerName, project.proxyMode || 'none', project.proxyIp)) moved++;
      } catch (error) {
        if (error.statusCode !== 404) {
          console.warn(`Could not check network of ${containerName}: ${error.message}`);
        }
      }
    }
    if (moved > 0) console.log(`Updated the network attachment of ${moved} workspace(s)`);
  }

  // Subnets of all workspace networks with their gateways. nginx denies the
  // platform API to these subnets; a gateway stays allowed because traffic
  // from the host itself (and Docker Desktop's port forwarding) arrives from
  // there.
  async getWorkspaceNetworkRanges() {
    const ranges = [];
    for (const name of this.workspaceNetworks()) {
      let info;
      try {
        info = await this.docker.getNetwork(name).inspect();
      } catch (error) {
        if (error.statusCode === 404) continue;
        throw error;
      }
      for (const cfg of (info.IPAM && info.IPAM.Config) || []) {
        if (cfg.Subnet) ranges.push({ network: name, subnet: cfg.Subnet, gateway: this.networkGateway(info, cfg) });
      }
    }
    return ranges;
  }

  // Gateways of nginx's networks that are not internal: a reverse proxy on
  // the Docker host reaches nginx through the published port and arrives
  // from one of them. Waits for nginx, which Compose starts after the server.
  async getHostGateways(maxWaitTime = 60000) {
    const deadline = Date.now() + maxWaitTime;
    let nginx;
    for (;;) {
      try {
        nginx = await this.docker.getContainer(this.nginxContainerName).inspect();
        break;
      } catch (error) {
        if (error.statusCode !== 404 || Date.now() > deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
    const gateways = [];
    for (const name of Object.keys((nginx.NetworkSettings && nginx.NetworkSettings.Networks) || {})) {
      const info = await this.docker.getNetwork(name).inspect();
      if (info.Internal) continue;
      for (const cfg of (info.IPAM && info.IPAM.Config) || []) {
        const gateway = this.networkGateway(info, cfg);
        if (gateway) gateways.push({ network: name, gateway });
      }
    }
    return gateways;
  }

  // Docker on Linux leaves a gateway it assigned itself out of IPAM.Config
  // (Docker Desktop lists it); that is the subnet's first address, reserved
  // by Docker. Internal networks get none: the host does not reach nginx
  // through them, and the address could otherwise belong to a workspace.
  networkGateway(info, cfg) {
    if (cfg.Gateway) return cfg.Gateway;
    if (info.Internal) return null;
    const range = parseIpv4Cidr(cfg.Subnet);
    return range ? intToIpv4(range.base + 1) : null;
  }

  async validateNetworkHealth() {
    try {
      const networkExists = await this.ensureNetworkExists();
      if (!networkExists) {
        return {
          healthy: false,
          error: `Network '${this.network}' does not exist`,
          recommendation: 'Run ./setup-network.sh to create the required network'
        };
      }
      
      // Get network details
      const network = this.docker.getNetwork(this.network);
      const networkInfo = await network.inspect();
      
      return {
        healthy: true,
        networkId: networkInfo.Id,
        subnet: networkInfo.IPAM.Config?.[0]?.Subnet || 'Unknown',
        connectedContainers: Object.keys(networkInfo.Containers || {}).length,
        details: networkInfo
      };
    } catch (error) {
      return {
        healthy: false,
        error: error.message,
        recommendation: 'Check Docker daemon and network configuration'
      };
    }
  }

  // Memory limit ('1g', '2g', … '32g'; the route checks the allowed range) -> bytes
  parseMemoryLimit(memoryLimit) {
    const bytes = sizeToBytes(memoryLimit);
    if (!bytes || !/g$/.test(memoryLimit)) {
      console.warn(`Invalid memory limit '${memoryLimit}', defaulting to 2GB`);
      return 2 * GiB;
    }
    return bytes;
  }

  // /dev/shm size ('64m', '1g', …) -> bytes; Docker's default is 64 MB
  parseShmSize(shmSize) {
    const bytes = sizeToBytes(shmSize);
    if (!bytes) {
      console.warn(`Invalid shared memory size '${shmSize}', defaulting to 64MB`);
      return 64 * MiB;
    }
    return bytes;
  }

  // Docker host facts needed for limits, read once: CPU count (NanoCpus must
  // not exceed it) and whether disk quotas (container, volumes) are supported.
  async getHostCapabilities() {
    if (this.hostCapabilities) return this.hostCapabilities;
    try {
      const info = await this.docker.info();
      const status = Object.fromEntries(info.DriverStatus || []);
      // overlay2 size limits need xfs with project quotas ('pquota')
      const diskQuota = info.Driver === 'overlay2' && status['Backing Filesystem'] === 'xfs';
      if (this.diskLimit && !diskQuota) {
        console.warn(`WORKSPACE_DISK_LIMIT=${this.diskLimit} is ignored: storage driver ${info.Driver} on ` +
          `${status['Backing Filesystem'] || 'unknown'} does not support disk quotas (needs overlay2 on xfs with pquota)`);
      }
      this.hostCapabilities = { ncpu: info.NCPU || null, memTotal: info.MemTotal || null, diskQuota };
    } catch (error) {
      console.warn(`Could not read Docker host info: ${error.message}`);
      this.hostCapabilities = { ncpu: null, memTotal: null, diskQuota: false };
    }
    return this.hostCapabilities;
  }

  // CPU cores ('1', '2', … '12'; the route checks the allowed range) ->
  // NanoCpus, capped at the host's CPU count
  cpuCoresToNanoCpus(cpuCores, hostCpus = null) {
    let cores = Number(cpuCores);
    if (!Number.isInteger(cores) || cores < 1) {
      console.warn(`Invalid CPU cores '${cpuCores}', defaulting to 2 cores`);
      cores = 2;
    }
    if (hostCpus) cores = Math.min(cores, hostCpus);
    return cores * 1e9;
  }

  // Returns sorted list of TCP ports the workspace container is listening on.
  // Filters out code-server's own 8082 and ports bound only to loopback.
  // Reads /proc/net/tcp{,6} directly to avoid depending on ss/netstat
  // being installed inside the workspace image.
  async getListeningPorts(projectId) {
    const containerName = `workspace-${projectId}`;
    try {
      const container = this.docker.getContainer(containerName);
      const info = await container.inspect();
      if (!info.State || !info.State.Running) {
        return [];
      }

      const exec = await container.exec({
        Cmd: ['sh', '-c', 'cat /proc/net/tcp 2>/dev/null; echo ---; cat /proc/net/tcp6 2>/dev/null'],
        AttachStdout: true,
        AttachStderr: true
      });
      const stream = await exec.start({});
      return this.parseListeningPorts(await this.streamToString(stream));
    } catch (err) {
      console.error(`getListeningPorts(${projectId}) failed:`, err.message);
      return [];
    }
  }
}

module.exports = DockerRuntime;
