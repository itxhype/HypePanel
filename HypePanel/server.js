const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const Docker = require('dockerode');
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const ADMIN_PASS = process.env.ADMIN_PASS || "admin123";
const HYPE_API_KEY = process.env.HYPE_API_KEY || "hype_live_987654321";

const BASE_DATA_DIR = "/var/lib/hypepanel";
const NATIVE_BASE_DIR = path.join(BASE_DATA_DIR, "servers");
const BACKUPS_DIR = path.join(BASE_DATA_DIR, "backups");
const META_DB_FILE = path.join(BASE_DATA_DIR, "metadata.json");

fs.mkdirSync(NATIVE_BASE_DIR, { recursive: true });
fs.mkdirSync(BACKUPS_DIR, { recursive: true });

app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/login', (req, res) => {
  const { password } = req.body;
  if (password === ADMIN_PASS) {
    return res.json({ success: true, token: HYPE_API_KEY });
  }
  res.status(401).json({ error: "Invalid Admin Password" });
});

app.use('/api', (req, res, next) => {
  if (req.path === '/login') return next();
  const auth = req.headers['x-api-key'] || req.query.token;
  if (auth === HYPE_API_KEY || auth === ADMIN_PASS) return next();
  return res.status(401).json({ error: "Unauthorized" });
});

let docker = null;
let USE_DOCKER = false;

try {
  if (fs.existsSync('/var/run/docker.sock') && process.env.FORCE_NATIVE !== 'true') {
    docker = new Docker({ socketPath: '/var/run/docker.sock' });
    execSync('docker info', { stdio: 'ignore' });
    USE_DOCKER = true;
    console.log("⚡ HypePanel v3.0 Engine: DOCKER MODE");
  }
} catch (e) {
  USE_DOCKER = false;
}
if (!USE_DOCKER) console.log("⚡ HypePanel v3.0 Engine: NATIVE (NON-DOCKER) MODE");

function readMeta() {
  if (!fs.existsSync(META_DB_FILE)) {
    return { nativeServers: [], databases: {}, schedules: {}, backups: {}, subusers: {}, nodes: [{ id: 'node-1', name: 'Primary-Node', location: 'Localhost', mode: USE_DOCKER ? 'Docker' : 'Native' }] };
  }
  try { return JSON.parse(fs.readFileSync(META_DB_FILE, 'utf8')); } catch { return { nativeServers: [], databases: {}, schedules: {}, backups: {}, subusers: {}, nodes: [] }; }
}
function writeMeta(data) {
  fs.writeFileSync(META_DB_FILE, JSON.stringify(data, null, 2));
}

const nativeProcesses = {};

async function runDockerExec(container, cmdArray) {
  const exec = await container.exec({ Cmd: cmdArray, AttachStdout: true, AttachStderr: true });
  const stream = await exec.start();
  return new Promise((resolve) => {
    let output = '';
    stream.on('data', chunk => { output += chunk.toString('utf8').replace(/[\x00-\x09\x0B-\x1F\x7F]/g, ''); });
    stream.on('end', () => resolve(output));
  });
}

app.get('/api/system', (req, res) => {
  const meta = readMeta();
  res.json({ mode: USE_DOCKER ? 'Docker' : 'Native (Non-Docker)', apiKey: HYPE_API_KEY, nodes: meta.nodes });
});

app.get('/api/servers', async (req, res) => {
  if (USE_DOCKER) {
    try {
      const containers = await docker.listContainers({ all: true });
      return res.json(containers.map(c => ({
        id: c.Id.substring(0, 12),
        name: c.Names[0].replace('/', ''),
        image: c.Image,
        state: c.State,
        mode: 'Docker'
      })));
    } catch (err) { return res.status(500).json({ error: err.message }); }
  } else {
    const meta = readMeta();
    return res.json(meta.nativeServers.map(s => ({
      ...s,
      state: nativeProcesses[s.id] && !nativeProcesses[s.id].proc.killed ? 'running' : 'stopped',
      mode: 'Native'
    })));
  }
});

app.get('/api/servers/:id/details', async (req, res) => {
  const { id } = req.params;
  const meta = readMeta();
  const extras = {
    databases: meta.databases[id] || [],
    schedules: meta.schedules[id] || [],
    backups: meta.backups[id] || [],
    subusers: meta.subusers[id] || []
  };

  if (USE_DOCKER) {
    try {
      const container = docker.getContainer(id);
      const info = await container.inspect();
      let memUsageMB = 0, memLimitMB = Math.round((info.HostConfig.Memory || 0) / 1024 / 1024);
      if (info.State.Running) {
        const stats = await container.stats({ stream: false });
        memUsageMB = Math.round((stats.memory_stats.usage || 0) / 1024 / 1024);
      }
      return res.json({
        id: info.Id.substring(0, 12),
        name: info.Name.replace('/', ''),
        image: info.Config.Image,
        state: info.State.Status,
        cmd: info.Config.Cmd ? info.Config.Cmd.join(' ') : 'Default Entrypoint',
        env: info.Config.Env || [],
        memUsageMB,
        memLimitMB,
        cpuPercent: info.HostConfig.NanoCpus ? (info.HostConfig.NanoCpus / 1e9) * 100 : 'Unlimited',
        ports: info.NetworkSettings.Ports || {},
        ...extras
      });
    } catch (err) { return res.status(500).json({ error: err.message }); }
  } else {
    const srv = meta.nativeServers.find(s => s.id === id);
    if (!srv) return res.status(404).json({ error: "Not found" });
    const isRunning = nativeProcesses[id] && !nativeProcesses[id].proc.killed;
    return res.json({
      id: srv.id,
      name: srv.name,
      image: srv.image + " (Native)",
      state: isRunning ? 'running' : 'stopped',
      cmd: srv.startupCmd || 'Auto-Detect Runtime',
      env: [`PORT=${srv.port || 'None'}`, `RAM=${srv.ramMB}MB`, `DIR=${path.join(NATIVE_BASE_DIR, id)}`],
      memUsageMB: isRunning ? Math.round(process.memoryUsage().rss / 1024 / 1024) : 0,
      memLimitMB: srv.ramMB,
      cpuPercent: srv.cpuPercent || 'Shared',
      ports: srv.port ? { [`${srv.port}/tcp`]: [{ HostPort: srv.port }] } : {},
      ...extras
    });
  }
});

function startNativeServer(srv) {
  const srvDir = path.join(NATIVE_BASE_DIR, srv.id);
  fs.mkdirSync(srvDir, { recursive: true });
  if (srv.image.includes('minecraft')) fs.writeFileSync(path.join(srvDir, 'eula.txt'), 'eula=true\n');

  const cmdToRun = srv.startupCmd && srv.startupCmd.trim() !== ''
    ? srv.startupCmd
    : srv.image.includes('minecraft') ? `java -Xms512M -Xmx${srv.ramMB}M -jar server.jar nogui`
    : srv.image.includes('python') ? `python3 main.py`
    : srv.image.includes('node') ? `node index.js` : `bash`;

  const proc = spawn('/bin/sh', ['-c', cmdToRun], { cwd: srvDir });
  nativeProcesses[srv.id] = { proc, logs: [`[HypeNode Native] Started: ${cmdToRun}\n`] };

  const pushLog = (data) => {
    const text = data.toString('utf8');
    if (nativeProcesses[srv.id]) {
      nativeProcesses[srv.id].logs.push(text);
      if (nativeProcesses[srv.id].logs.length > 300) nativeProcesses[srv.id].logs.shift();
    }
    io.to(srv.id).emit('console_output', text);
  };
  proc.stdout.on('data', pushLog);
  proc.stderr.on('data', pushLog);
  proc.on('close', (code) => {
    pushLog(`\n[HypeNode Native] Exited with code ${code}\n`);
    delete nativeProcesses[srv.id];
  });
}

app.post('/api/servers/create', async (req, res) => {
  const { name, image, ramMB, cpuPercent, port, startupCmd } = req.body;
  if (USE_DOCKER) {
    try {
      await new Promise((resolve, reject) => {
        docker.pull(image, (err, stream) => {
          if (err) return reject(err);
          docker.modem.followProgress(stream, (err) => (err ? reject(err) : resolve()));
        });
      });
      const envVars = image.includes('minecraft') ? ['EULA=TRUE', `MEMORY=${ramMB}M`] : [];
      const config = {
        Image: image,
        name,
        Tty: true,
        OpenStdin: true,
        Env: envVars,
        HostConfig: {
          Memory: parseInt(ramMB) * 1024 * 1024,
          NanoCpus: cpuPercent ? Math.round((parseInt(cpuPercent) / 100) * 1e9) : 0,
          PortBindings: port ? { [`${port}/tcp`]: [{ HostPort: `${port}` }], [`${port}/udp`]: [{ HostPort: `${port}` }] } : {}
        }
      };
      if (startupCmd && startupCmd.trim() !== '') config.Cmd = ['/bin/sh', '-c', startupCmd];
      const container = await docker.createContainer(config);
      await container.start();
      return res.json({ success: true, id: container.id.substring(0, 12) });
    } catch (err) { return res.status(500).json({ error: err.message }); }
  } else {
    const id = Math.random().toString(36).substring(2, 10);
    const meta = readMeta();
    const newSrv = { id, name, image, ramMB: parseInt(ramMB) || 1024, cpuPercent: cpuPercent || 100, port, startupCmd: startupCmd || '' };
    meta.nativeServers.push(newSrv);
    writeMeta(meta);
    startNativeServer(newSrv);
    return res.json({ success: true, id });
  }
});

app.post('/api/servers/:id/:action', async (req, res) => {
  const { id, action } = req.params;
  if (USE_DOCKER) {
    const container = docker.getContainer(id);
    try {
      if (action === 'start') await container.start();
      if (action === 'stop') await container.stop();
      if (action === 'restart') await container.restart();
      if (action === 'kill') await container.kill();
      if (action === 'delete') await container.remove({ force: true });
      return res.json({ success: true });
    } catch (err) { return res.status(500).json({ error: err.message }); }
  } else {
    const meta = readMeta();
    const srv = meta.nativeServers.find(s => s.id === id);
    if (!srv) return res.status(404).json({ error: "Not found" });
    if (action === 'start' && !nativeProcesses[id]) startNativeServer(srv);
    if ((action === 'stop' || action === 'kill') && nativeProcesses[id]) { nativeProcesses[id].proc.kill('SIGKILL'); delete nativeProcesses[id]; }
    if (action === 'restart') { if (nativeProcesses[id]) nativeProcesses[id].proc.kill('SIGKILL'); setTimeout(() => startNativeServer(srv), 500); }
    if (action === 'delete') {
      if (nativeProcesses[id]) nativeProcesses[id].proc.kill('SIGKILL');
      delete nativeProcesses[id];
      fs.rmSync(path.join(NATIVE_BASE_DIR, id), { recursive: true, force: true });
      meta.nativeServers = meta.nativeServers.filter(s => s.id !== id);
      writeMeta(meta);
    }
    return res.json({ success: true });
  }
});

app.get('/api/servers/:id/files', async (req, res) => {
  const { id } = req.params;
  if (USE_DOCKER) {
    const dir = req.query.path || '/data';
    try {
      const listing = await runDockerExec(docker.getContainer(id), ['/bin/sh', '-c', `mkdir -p "${dir}" && ls -la "${dir}"`]);
      return res.json({ listing });
    } catch (err) { return res.status(500).json({ error: err.message }); }
  } else {
    const srvDir = path.join(NATIVE_BASE_DIR, id);
    fs.mkdirSync(srvDir, { recursive: true });
    return res.json({ listing: fs.readdirSync(srvDir).join('\n') || `Empty (${srvDir})` });
  }
});

app.get('/api/servers/:id/file-content', async (req, res) => {
  const { id } = req.params;
  const filePath = req.query.path;
  if (USE_DOCKER) {
    try {
      const content = await runDockerExec(docker.getContainer(id), ['/bin/sh', '-c', `cat "${filePath}"`]);
      return res.json({ content });
    } catch (err) { return res.status(500).json({ error: err.message }); }
  } else {
    const fullPath = path.join(NATIVE_BASE_DIR, id, path.basename(filePath));
    return res.json({ content: fs.existsSync(fullPath) ? fs.readFileSync(fullPath, 'utf8') : '' });
  }
});

app.post('/api/servers/:id/file-save', async (req, res) => {
  const { id } = req.params;
  const { filePath, content } = req.body;
  if (USE_DOCKER) {
    try {
      const b64 = Buffer.from(content).toString('base64');
      await runDockerExec(docker.getContainer(id), ['/bin/sh', '-c', `echo "${b64}" | base64 -d > "${filePath}"`]);
      return res.json({ success: true });
    } catch (err) { return res.status(500).json({ error: err.message }); }
  } else {
    const srvDir = path.join(NATIVE_BASE_DIR, id);
    fs.mkdirSync(srvDir, { recursive: true });
    fs.writeFileSync(path.join(srvDir, path.basename(filePath)), content, 'utf8');
    return res.json({ success: true });
  }
});

app.post('/api/servers/:id/databases', (req, res) => {
  const { id } = req.params;
  const { dbName } = req.body;
  const meta = readMeta();
  meta.databases[id] = meta.databases[id] || [];
  meta.databases[id].push({
    name: dbName || `s${id}_db`,
    user: `u_${id}`,
    password: Math.random().toString(36).slice(-10),
    host: '127.0.0.1:3306'
  });
  writeMeta(meta);
  res.json({ success: true });
});

app.post('/api/servers/:id/schedules', (req, res) => {
  const { id } = req.params;
  const { name, cron, command } = req.body;
  const meta = readMeta();
  meta.schedules[id] = meta.schedules[id] || [];
  meta.schedules[id].push({ id: Date.now().toString(36), name, cron, command, active: true });
  writeMeta(meta);
  res.json({ success: true });
});

app.post('/api/servers/:id/backups', (req, res) => {
  const { id } = req.params;
  const { name } = req.body;
  const meta = readMeta();
  meta.backups[id] = meta.backups[id] || [];
  const bkpId = `bkp_${Date.now()}`;
  if (!USE_DOCKER) {
    const srvDir = path.join(NATIVE_BASE_DIR, id);
    if (fs.existsSync(srvDir)) {
      try { execSync(`tar -czf ${path.join(BACKUPS_DIR, bkpId + '.tar.gz')} -C ${srvDir} .`); } catch {}
    }
  }
  meta.backups[id].push({ id: bkpId, name: name || 'Manual Backup', createdAt: new Date().toISOString() });
  writeMeta(meta);
  res.json({ success: true });
});

app.post('/api/servers/:id/subusers', (req, res) => {
  const { id } = req.params;
  const { email, role } = req.body;
  const meta = readMeta();
  meta.subusers[id] = meta.subusers[id] || [];
  meta.subusers[id].push({ email, role: role || 'Moderator' });
  writeMeta(meta);
  res.json({ success: true });
});

io.on('connection', (socket) => {
  let logStream = null;
  socket.on('attach_console', async (id) => {
    if (USE_DOCKER) {
      if (logStream) logStream.destroy();
      try {
        logStream = await docker.getContainer(id).logs({ follow: true, stdout: true, stderr: true, tail: 70 });
        logStream.on('data', (chunk) => socket.emit('console_output', chunk.toString('utf8')));
      } catch (err) { socket.emit('console_output', `\r\n[HypePanel]: ${err.message}\r\n`); }
    } else {
      socket.rooms.forEach(r => { if (r !== socket.id) socket.leave(r); });
      socket.join(id);
      if (nativeProcesses[id]) socket.emit('console_output', nativeProcesses[id].logs.join(''));
      else socket.emit('console_output', `[HypeNode Native] Offline. Click Start.\n`);
    }
  });

  socket.on('send_command', async ({ containerId, command }) => {
    if (USE_DOCKER) {
      try {
        const exec = await docker.getContainer(containerId).exec({ Cmd: ['/bin/sh', '-c', command], AttachStdout: true, AttachStderr: true });
        const stream = await exec.start();
        stream.on('data', (chunk) => socket.emit('console_output', chunk.toString('utf8')));
      } catch (err) { socket.emit('console_output', `\r\n[Error]: ${err.message}\r\n`); }
    } else if (nativeProcesses[containerId]) {
      nativeProcesses[containerId].proc.stdin.write(command + '\n');
    }
  });
});

server.listen(PORT, () => console.log(`⚡ HypePanel v3.0 LIVE on port ${PORT}`));
