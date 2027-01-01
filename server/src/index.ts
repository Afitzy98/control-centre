import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { loadAgent } from './agent.js';
import { ICON_TYPES } from './icons.js';
import { defaultModel, EFFORTS, modelOptions, refreshModels } from './models.js';
import { login, logout, isAuthed, requireAuth } from './auth.js';
import { build } from './build.js';
import { RESTART_FLAG, RESTART_WAITING, config } from './config.js';
import {
  PROFILES,
  ValidationError,
  createProject,
  deleteProject,
  discoverFolders,
  ensureGeneralProject,
  fillMissingIcons,
  getProject,
  isGeneral,
  listProjects,
  projectStatus,
  updateProject,
} from './projects.js';
import { CHAT_FIRST_RUNS, CHAT_PAGE_RUNS, RunManager, type ApprovalDecision, type ChatEvent, type RunEvent, type TransientEvent } from './runs.js';
import { engineAvailable, engineVoices, offerCall, touchEngine, warmEngine } from './callengine.js';
import { sttAvailable, transcribe, warmStt } from './stt.js';
import { synthesize, voiceEngine, voiceReady, VOICES, warm } from './tts.js';
import { attachedFile, checkImages, IMAGE_TYPES, localImage, MAX_FILE_MB, saveFile, saveUpload, uploadFile } from './uploads.js';
import { readStatsFor } from './stats.js';
import { readAllUsage } from './usage.js';
import { ACCOUNTS } from './accounts.js';
import { checkSwitch, currentSwitch, endSwitch, startSwitch } from './switch.js';
import { MACHINE } from './machine.js';
import { isMachine, LOCAL, LOCAL_MACHINE, MACHINES, machineStatus, remoteImage } from './machines.js';
import { Messaging } from './messaging.js';
import { chatTask, createTask, deleteTask, getTask, linkChat, listTasks, NotFound, openCounts, taskNote, updateTask, type TaskState } from './tasks.js';

ensureGeneralProject();
fillMissingIcons();
void refreshModels();

const runs = new RunManager(await loadAgent());
// Messages between chats' agents: routes them, and gives every run the tools to send them.
const messaging = new Messaging(runs);
const app = express();

app.set('trust proxy', 'loopback'); // Tailscale Serve connects from localhost
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

// --- Public -------------------------------------------------------------------
app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});
app.get('/api/me', (req, res) => {
  res.json({ authed: isAuthed(req), tokenLogin: Boolean(config.token) });
});
app.post('/api/login', login);
app.post('/api/logout', logout);

// --- Everything else needs a session ---------------------------------------------
app.use('/api', requireAuth);

app.get('/api/meta', (_req, res) => {
  res.json({
    profiles: PROFILES,
    projectRoots: config.projectRoots,
    maxConcurrentRuns: config.maxConcurrentRuns,
    auth: process.env.ANTHROPIC_API_KEY ? 'api-key' : 'claude-login',
    // Claude Code logins a project can run on, the Mac's own ('') first.
    accounts: ACCOUNTS,
    build: build.id,
    machine: MACHINE,
    // A deploy is built and waiting for these runs to finish before the server restarts onto it.
    update: existsSync(RESTART_FLAG) ? { waitingFor: runs.liveRuns() } : null,
  });
});

// Applies a waiting update now: interrupts the runs it was waiting for, then restarts.
app.post('/api/restart', (_req, res) => {
  if (!existsSync(RESTART_FLAG)) return void res.status(409).json({ error: 'No update is waiting' });
  res.json({ ok: true });
  setTimeout(() => restart('Restart requested from the app'), 200);
});

// Each account's session and weekly use, as its latest run reported it, and any account borrowed.
app.get('/api/usage', (_req, res) => {
  res.json({ accounts: readAllUsage(), switch: currentSwitch(), now: Date.now() });
});

// Borrow an account while another is out of usage: projects on `from` run on `to` until `from` resets.
app.post('/api/accounts/switch', (req, res) => {
  res.json({ switch: startSwitch(req.body?.from, req.body?.to) });
});

// Switch back now. Agents already running on the borrowed account carry on there.
app.delete('/api/accounts/switch', (_req, res) => {
  endSwitch();
  res.json({ switch: null });
});

// This Mac: CPU, memory, disk, temperatures, fans and power, read when asked.
// `?machine=<id>` reads another machine in MACHINES over SSH instead; 503 if it doesn't answer.
app.get('/api/stats', async (req, res) => {
  const stats = await readStatsFor(typeof req.query.machine === 'string' ? req.query.machine : undefined);
  if (!stats) return void res.status(503).json({ error: 'That machine is offline' });
  res.json(stats);
});

app.get('/api/projects', async (_req, res) => {
  const live = new Map<string, 'running' | 'waiting'>();
  for (const run of runs.list({ live: true, limit: 100 })) {
    if (live.get(run.project_id) !== 'waiting') live.set(run.project_id, run.status as 'running' | 'waiting');
  }
  const unread = runs.unreadByProject();
  const projects = await Promise.all(
    listProjects().map(async (p) => ({
      ...p,
      general: isGeneral(p),
      status: await projectStatus(p.path),
      latestChat: runs.chats(p.id, 1)[0] ?? null,
      live: live.get(p.id) ?? null,
      unread: unread.get(p.id) ?? 0,
    })),
  );
  res.json(projects);
});

app.post('/api/projects', (req, res) => {
  res.status(201).json(createProject(req.body ?? {}));
});

app.get('/api/projects/:id', async (req, res) => {
  const project = getProject(req.params.id);
  if (!project) return void res.status(404).json({ error: 'Project not found' });
  res.json({ ...project, general: isGeneral(project), status: await projectStatus(project.path), chats: runs.chats(project.id) });
});

// A project's logo, for an <img>. Only image types, sandboxed so an SVG can't run script even
// if opened on its own; the UI adds ?v=<updated_at>, so the short cache never shows a stale one.
app.get('/api/projects/:id/icon', (req, res) => {
  const project = getProject(req.params.id);
  const type = project?.icon ? ICON_TYPES[path.extname(project.icon).toLowerCase()] : undefined;
  if (!project?.icon || !type) return void res.status(404).json({ error: 'No icon' });
  let body: Buffer;
  try {
    if (statSync(project.icon).size > 2_000_000) return void res.status(413).json({ error: 'Icon too large' });
    body = readFileSync(project.icon);
  } catch {
    return void res.status(404).json({ error: 'Icon file missing' });
  }
  res.set({
    'Content-Type': type,
    'Content-Security-Policy': 'sandbox',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=300',
  });
  res.send(body);
});

// The models to offer, as Claude Code lists them, and what "Default" currently runs.
app.get('/api/models', (_req, res) => {
  void refreshModels();
  res.json({ models: modelOptions(), defaultModel: defaultModel(), efforts: EFFORTS });
});

app.patch('/api/projects/:id', (req, res) => {
  res.json(updateProject(req.params.id, req.body ?? {}));
});

// The computers agents can run on (MACHINES in .env), this one first, with whether each answers
// over SSH (checked at most every 30 s) and how many agents run on it now.
app.get('/api/machines', async (_req, res) => {
  const running = new Map<string, number>();
  for (const run of runs.list({ live: true })) running.set(run.machine ?? LOCAL, (running.get(run.machine ?? LOCAL) ?? 0) + 1);
  const others = await Promise.all(
    MACHINES.map(async (m) => {
      const status = await machineStatus(m);
      return { id: m.id, name: m.name, ssh: m.ssh, local: false, online: status.ok, error: status.ok ? undefined : status.error, running: running.get(m.id) ?? 0 };
    }),
  );
  res.json([{ id: LOCAL, name: LOCAL_MACHINE.name, ssh: null, local: true, online: true, running: running.get(LOCAL) ?? 0 }, ...others]);
});

app.delete('/api/projects/:id', (req, res) => {
  if (runs.list({ projectId: req.params.id, live: true }).length) {
    throw new ValidationError('Stop the running agents in this project first');
  }
  deleteProject(req.params.id);
  res.json({ ok: true });
});

// --- Tasks: each project's GitHub issues, or tasks kept here for a project with no GitHub repo ---

const taskProject = (id: unknown) => {
  const project = typeof id === 'string' ? getProject(id) : undefined;
  if (!project) throw new ValidationError('Project not found');
  return project;
};

app.get('/api/tasks', async (req, res) => {
  const state: TaskState = req.query.state === 'closed' ? 'closed' : 'open';
  const projects = typeof req.query.projectId === 'string' ? [taskProject(req.query.projectId)] : listProjects();
  res.json(await listTasks(projects, state));
});

// Open tasks per project, from what's already been read: for the counts beside Tasks.
app.get('/api/tasks/counts', async (_req, res) => {
  res.json(await openCounts(listProjects()));
});

app.post('/api/tasks', async (req, res) => {
  const { projectId, title, body } = req.body ?? {};
  res.status(201).json(await createTask(taskProject(projectId), { title, body }));
});

app.get('/api/tasks/:projectId/:ref', async (req, res) => {
  res.json(await getTask(taskProject(req.params.projectId), req.params.ref));
});

app.patch('/api/tasks/:projectId/:ref', async (req, res) => {
  const { title, body, state } = req.body ?? {};
  res.json(await updateTask(taskProject(req.params.projectId), req.params.ref, { title, body, state }));
});

app.delete('/api/tasks/:projectId/:ref', (req, res) => {
  deleteTask(taskProject(req.params.projectId), req.params.ref);
  res.json({ ok: true });
});

app.get('/api/discover', (_req, res) => {
  res.json(discoverFolders());
});

app.get('/api/runs', (req, res) => {
  const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
  const live = req.query.live === '1' || req.query.live === 'true';
  const names = new Map(listProjects().map((p) => [p.id, p.name]));
  res.json(runs.list({ projectId, live }).map((r) => ({ ...r, project_name: names.get(r.project_id) ?? '?', chat_title: runs.chatTitle(r.chat_id) })));
});

// Starts a run. Pass chatId to send a follow-up in an existing chat; projectId can then be left out.
app.post('/api/runs', async (req, res) => {
  const { projectId, prompt, chatId, profile, model, effort, voice, images, task: taskRef, machine } = req.body ?? {};
  if (chatId !== undefined && typeof chatId !== 'string') throw new ValidationError('chatId must be a string');
  const chatProjectId = chatId ? runs.chatRuns(chatId)[0]?.project_id : undefined;
  if (chatId && !chatProjectId) throw new ValidationError('Chat not found');
  const id = typeof projectId === 'string' ? projectId : chatProjectId;
  const project = id ? getProject(id) : undefined;
  if (!project) throw new ValidationError('Project not found');
  if (profile !== undefined && !PROFILES.includes(profile)) throw new ValidationError('Unknown profile');
  if (effort !== undefined && effort !== null && effort !== '' && !EFFORTS.includes(effort)) {
    throw new ValidationError('Unknown effort level');
  }
  if (machine !== undefined && !isMachine(machine)) throw new ValidationError('Unknown machine');
  // A new chat started from a task: the agent is told what the task says, and the task lists the chat.
  if (taskRef !== undefined && (typeof taskRef !== 'string' || chatId)) throw new ValidationError('task must be a task ref, for a new chat');
  const task = taskRef ? await getTask(project, taskRef) : null;
  const run = runs.start(project, String(prompt ?? ''), {
    chatId: chatId || undefined,
    profile,
    model: typeof model === 'string' ? model : undefined,
    effort: effort === undefined ? undefined : effort || null,
    voice: voice === true,
    images: checkImages(images),
    note: task ? taskNote(task) : undefined,
    machine,
  });
  if (task) linkChat(run.chat_id, project.id, task.ref);
  messaging.userWrote(run.chat_id);
  res.status(201).json(run);
});

app.get('/api/runs/:id', (req, res) => {
  const run = runs.get(req.params.id);
  if (!run) return void res.status(404).json({ error: 'Run not found' });
  const project = getProject(run.project_id);
  res.json({ ...run, project_name: project?.name ?? '?', project_path: project?.path, active: runs.isActive(run.id) });
});

app.get('/api/chats/:id', (req, res) => {
  const chatRuns = runs.chatRuns(req.params.id);
  if (!chatRuns.length) return void res.status(404).json({ error: 'Chat not found' });
  const project = getProject(chatRuns[0].project_id);
  res.json({
    id: req.params.id,
    project_id: chatRuns[0].project_id,
    project_name: project?.name ?? '?',
    project_path: project?.path,
    // The Claude Code login its project runs on, for the usage pills beside the composer.
    // The Claude Code login its project is on (the app applies any account borrowed for it).
    account: project?.account ?? '',
    // The name you gave it, if any; otherwise it goes by its first message.
    title: runs.chatTitle(req.params.id),
    runs: chatRuns.map((r) => ({ ...r, active: runs.isActive(r.id) })),
    // How full the session's context is, as its latest turn left it.
    context: runs.chatContext(req.params.id),
    autoCompactPercent: config.autoCompactPercent,
    // The task it was started from, if any.
    task: chatTask(req.params.id),
    // Its address for other chats' agents, which chats it takes messages from, and pairs waiting for you.
    messaging: messaging.chatInfo(req.params.id),
    // Where its next run goes unless the composer picks another: where it last ran.
    machine: chatRuns[chatRuns.length - 1].machine ?? LOCAL,
  });
});

// Renames a chat; an empty title gives it back its first message as its name.
app.patch('/api/chats/:id', (req, res) => {
  if (!runs.chatRuns(req.params.id).length) return void res.status(404).json({ error: 'Chat not found' });
  const title = req.body?.title;
  if (typeof title !== 'string') throw new ValidationError('title must be a string');
  const clean = title.replace(/\s+/g, ' ').trim();
  if (clean.length > 200) throw new ValidationError('Keep the name under 200 characters');
  runs.renameChat(req.params.id, clean);
  res.json({ ok: true, title: clean || null });
});

// Deletes a chat and everything in it. Not while an agent is working in it.
app.delete('/api/chats/:id', (req, res) => {
  if (!runs.chatRuns(req.params.id).length) return void res.status(404).json({ error: 'Chat not found' });
  runs.deleteChat(req.params.id);
  res.json({ ok: true });
});

// You've opened the chat: what finished in it so far is no longer unread.
app.post('/api/chats/:id/seen', (req, res) => {
  if (!runs.chatRuns(req.params.id).length) return void res.status(404).json({ error: 'Chat not found' });
  runs.markSeen(req.params.id);
  res.json({ ok: true });
});

// Earlier runs of a long chat, with all their events: the page before the run given.
app.get('/api/chats/:id/history', (req, res) => {
  const chatId = req.params.id;
  if (!runs.chatRuns(chatId).length) return void res.status(404).json({ error: 'Chat not found' });
  const before = typeof req.query.before === 'string' ? req.query.before : undefined;
  const page = runs.chatPage(chatId, CHAT_PAGE_RUNS, before);
  res.json({ events: runs.chatEvents(chatId, 0, page.runIds), earlier: page.earlier });
});

// Compacts the chat's conversation now, or once the agent finishes what it's doing.
app.post('/api/chats/:id/compact', (req, res) => {
  const chatRuns = runs.chatRuns(req.params.id);
  if (!chatRuns.length) return void res.status(404).json({ error: 'Chat not found' });
  const project = getProject(chatRuns[0].project_id);
  if (!project) throw new ValidationError('Project not found');
  res.json(runs.compact(project, req.params.id));
});

// A message for a chat: joins its running agent at the next turn boundary, or starts the next run.
app.post('/api/chats/:id/messages', (req, res) => {
  const chatRuns = runs.chatRuns(req.params.id);
  if (!chatRuns.length) return void res.status(404).json({ error: 'Chat not found' });
  const project = getProject(chatRuns[0].project_id);
  if (!project) throw new ValidationError('Project not found');
  const { text, profile, model, effort, voice, cutOff, images, fresh, machine } = req.body ?? {};
  if (profile !== undefined && !PROFILES.includes(profile)) throw new ValidationError('Unknown profile');
  if (machine !== undefined && !isMachine(machine)) throw new ValidationError('Unknown machine');
  if (effort !== undefined && effort !== null && effort !== '' && !EFFORTS.includes(effort)) {
    throw new ValidationError('Unknown effort level');
  }
  const result = runs.postMessage(project, req.params.id, String(text ?? ''), {
    profile,
    model: typeof model === 'string' ? model : undefined,
    effort: effort === undefined ? undefined : effort || null,
    voice: voice === true,
    cutOff: voice === true && typeof cutOff === 'string' && cutOff.trim() ? cutOff.trim().slice(0, 400) : undefined,
    images: checkImages(images),
    fresh: fresh === true,
    machine,
  });
  messaging.userWrote(req.params.id);
  res.status(201).json(result.run ? { run: result.run } : { queued: true, eventId: result.eventId });
});

// --- Messages between chats' agents ------------------------------------------------------

// A chat's address and which chats it takes messages from.
app.patch('/api/chats/:id/messaging', (req, res) => {
  if (!runs.chatRuns(req.params.id).length) return void res.status(404).json({ error: 'Chat not found' });
  const { address, acceptProject, acceptOther } = req.body ?? {};
  res.json(messaging.updateChat(req.params.id, { address, acceptProject, acceptOther }));
});

// Every pair of chats that have messaged (only those touching a project's chats with ?projectId=), and the global pause.
app.get('/api/messaging', (req, res) => {
  const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
  res.json({ paused: messaging.globalPaused(), threads: messaging.threads(projectId) });
});

// Pauses or resumes all agent messaging: while paused, messages wait.
app.post('/api/messaging', (req, res) => {
  if (typeof req.body?.paused !== 'boolean') throw new ValidationError('paused must be true or false');
  messaging.setGlobalPaused(req.body.paused);
  res.json({ paused: messaging.globalPaused() });
});

// The messages between two chats, oldest first.
app.get('/api/messaging/:a/:b', (req, res) => {
  res.json(messaging.thread(req.params.a, req.params.b));
});

// Two chats used up their turns without you: give them a fresh budget.
app.post('/api/messaging/:a/:b/resume', (req, res) => {
  messaging.resume(req.params.a, req.params.b);
  res.json({ ok: true });
});

// Withdraws a message the agent hasn't been handed yet.
app.delete('/api/chats/:id/messages/:eventId', (req, res) => {
  if (!runs.cancelMessage(req.params.id, Number(req.params.eventId))) {
    return void res.status(409).json({ error: 'That message has already reached the agent' });
  }
  res.json({ ok: true });
});

app.post('/api/runs/:id/stop', async (req, res) => {
  res.json({ stopped: await runs.stop(req.params.id) });
});

app.post('/api/runs/:id/approvals/:approvalId', (req, res) => {
  const decision = req.body?.decision as ApprovalDecision;
  if (!['allow', 'allow_session', 'deny', 'answer'].includes(decision)) throw new ValidationError('Unknown decision');
  const answers = req.body?.answers;
  if (decision === 'answer') {
    const valid = answers && typeof answers === 'object' && !Array.isArray(answers) && Object.values(answers).every((a) => typeof a === 'string');
    if (!valid) throw new ValidationError('Answers must map each question to a string');
  }
  const ok = runs.resolveApproval(req.params.id, req.params.approvalId, decision, req.body?.message, decision === 'answer' ? answers : undefined);
  if (!ok) return void res.status(409).json({ error: 'That approval is no longer pending' });
  res.json({ ok: true });
});

function openEventStream(req: Request, res: Response): number {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  return Number(req.headers['last-event-id'] ?? req.query.after ?? 0) || 0;
}

function keepAlive(res: Response, cleanup: () => void): void {
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);
  res.on('close', () => {
    clearInterval(heartbeat);
    cleanup();
  });
}

// Server-Sent Events: replays stored events, then streams live ones until the run ends.
app.get('/api/runs/:id/events', (req, res) => {
  const runId = req.params.id;
  if (!runs.get(runId)) return void res.status(404).json({ error: 'Run not found' });

  const after = openEventStream(req, res);

  let lastSent = after;
  const send = (event: RunEvent) => {
    if (event.seq <= lastSent) return;
    lastSent = event.seq;
    res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
    if (event.type === 'end') res.end();
  };

  // Subscribe before replaying so nothing slips through the gap; buffer until replay is done.
  const buffered: RunEvent[] = [];
  let replaying = true;
  const unsubscribe = runs.subscribe(runId, (e) => (replaying ? buffered.push(e) : send(e)));
  for (const event of runs.events(runId, after)) send(event);
  replaying = false;
  for (const event of buffered) send(event);

  if (!unsubscribe) {
    // Finished (or interrupted by a restart) — tell the client there is nothing more.
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ seq: lastSent, type: 'end', data: {}, at: Date.now() })}\n\n`);
      res.end();
    }
    return;
  }

  keepAlive(res, unsubscribe);
});

// Every event in a chat, in order, each with its run id. Stays open because follow-ups keep joining.
// With ?recent=1 a first connection replays only the latest runs; /history has the earlier ones.
app.get('/api/chats/:id/events', (req, res) => {
  const chatId = req.params.id;
  if (!runs.chatRuns(chatId).length) return void res.status(404).json({ error: 'Chat not found' });

  let lastSent = openEventStream(req, res);
  const recent = !lastSent && req.query.recent === '1' ? runs.chatPage(chatId, CHAT_FIRST_RUNS).runIds : undefined;
  const send = (event: ChatEvent) => {
    if (event.id <= lastSent) return;
    lastSent = event.id;
    res.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
  };

  // Live output deltas aren't stored: no id line, so Last-Event-ID only ever names stored events.
  // Each carries its block and offset, so the client can drop text it already has.
  const sendTransient = (event: TransientEvent) => res.write(`data: ${JSON.stringify({ ...event, transient: true })}\n\n`);

  const buffered: (ChatEvent | TransientEvent)[] = [];
  let replaying = true;
  const unsubscribe = runs.subscribeChat(chatId, (e) => (replaying ? buffered.push(e) : send(e)));
  const unsubscribeTransient = runs.subscribeTransient(chatId, (e) => (replaying ? buffered.push(e) : sendTransient(e)));
  for (const event of runs.chatEvents(chatId, lastSent, recent)) send(event);
  // Then the block being written now, in full: a reconnect picks up mid-sentence.
  for (const draft of runs.drafts(chatId)) sendTransient(draft);
  replaying = false;
  for (const event of buffered) {
    if ('id' in event) send(event);
    else sendTransient(event);
  }
  // Caught up: the client draws what's arrived in one go, already at the bottom.
  res.write('event: ready\ndata: {}\n\n');

  keepAlive(res, () => {
    unsubscribe();
    unsubscribeTransient();
  });
});

// --- Images and files attached to messages ---------------------------------------------

// An image (PNG, JPEG, GIF, WebP, shrunk by the phone) as its type; any other file with its name in X-File-Name.
app.post('/api/uploads', express.raw({ type: () => true, limit: `${MAX_FILE_MB}mb` }), (req, res) => {
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim();
  if (!Buffer.isBuffer(req.body)) throw new ValidationError('Nothing was uploaded');
  const name = req.headers['x-file-name'];
  if (typeof name === 'string') {
    let decoded: string;
    try {
      decoded = decodeURIComponent(name);
    } catch {
      throw new ValidationError('The file name can’t be read');
    }
    return void res.status(201).json({ id: saveFile(req.body, decoded) });
  }
  if (!IMAGE_TYPES[type]) throw new ValidationError('Only PNG, JPEG, GIF and WebP images can be attached as images');
  res.status(201).json({ id: saveUpload(req.body, type) });
});

// Images are shown, sandboxed; any other file is only ever downloaded, never shown or run.
app.get('/api/uploads/:id', (req, res) => {
  const attached = attachedFile(req.params.id);
  if (attached) {
    return void res.download(attached.file, attached.name, {
      dotfiles: 'allow',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Security-Policy': 'sandbox', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  const upload = uploadFile(req.params.id);
  if (!upload) return void res.status(404).json({ error: 'Image not found' });
  // DATA_DIR is usually a dot folder (~/.control-centre), which sendFile refuses unless told to.
  // The headers go only on a file actually sent, so an error is never cached for a year as an image.
  res.sendFile(upload.file, {
    dotfiles: 'allow',
    headers: {
      'Content-Type': upload.type,
      'Content-Security-Policy': 'sandbox',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=31536000, immutable',
    },
  });
});

// A plot or picture an agent put in its reply, by its path on this Mac (see localImage), or on
// the machine the agent ran on (remoteImage).
app.get('/api/files', async (req, res) => {
  const image = typeof req.query.path === 'string' ? localImage(req.query.path) : undefined;
  if (!image) {
    const remote = typeof req.query.path === 'string' ? await remoteImage(req.query.path) : undefined;
    if (!remote) return void res.status(404).json({ error: 'Image not found' });
    res.set({ 'Content-Type': remote.type, 'Content-Security-Policy': 'sandbox', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-cache' });
    return void res.send(remote.data);
  }
  res.set({
    'Content-Type': image.type,
    'Content-Security-Policy': 'sandbox',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-cache',
  });
  res.sendFile(image.file, { dotfiles: 'allow' });
});

// --- Voice calls: natural speech made on this Mac -------------------------------------

app.get('/api/voices', (_req, res) => {
  // stt: whether calls can send their audio here for Whisper, rather than use the browser's recognizer.
  // callEngine: whether a call can run through the call engine (WebRTC, Pipecat) instead.
  res.json({ voices: VOICES, ready: voiceReady(), engine: voiceEngine(), stt: sttAvailable(), callEngine: engineAvailable(), engineVoices: engineAvailable() ? engineVoices() : [] });
});

// A call is starting: load the voice model now, so the first reply isn't kept waiting.
app.post('/api/voices/warm', (req, res) => {
  warm();
  if (sttAvailable()) warmStt(voiceMachine(req.query.machine)).catch((err) => console.error(`Whisper: ${err.message}`));
  res.json({ ready: voiceReady() });
});

// A call is on in this chat (sent every 20 s), or has ended: its run stays open between turns while it's on.
app.post('/api/chats/:id/call', (req, res) => {
  const on = req.body?.on !== false;
  runs.markCall(req.params.id, on);
  if (on) touchEngine();
  res.json({ ok: true });
});

// A call through the call engine is starting: load it (and Whisper) now, before the phone connects.
app.post('/api/call/warm', (_req, res) => {
  if (!engineAvailable()) return void res.status(503).json({ error: 'The call engine isn’t set up on this Mac' });
  warmEngine().catch((err) => console.error(`Call engine: ${err.message}`));
  res.json({ ok: true });
});

// The phone's WebRTC offer for a call, passed to the call engine, which answers it.
app.post('/api/call/offer', async (req, res) => {
  const { sdp, type, voice } = req.body ?? {};
  if (typeof sdp !== 'string' || type !== 'offer') throw new ValidationError('Send a WebRTC offer');
  try {
    res.json(await offerCall({ sdp, type, voice: typeof voice === 'string' ? voice : undefined }));
  } catch (err) {
    res.status(503).json({ error: (err as Error).message });
  }
});

// `?machine=<id>` on the voice endpoints: hear it with Whisper on the machine the chat runs on.
const voiceMachine = (id: unknown) => (isMachine(id) ? id : LOCAL);

// Dictation is starting: load Whisper now, without the voice a call needs as well.
app.post('/api/transcribe/warm', (req, res) => {
  if (sttAvailable()) warmStt(voiceMachine(req.query.machine)).catch((err) => console.error(`Whisper: ${err.message}`));
  res.json({ ok: sttAvailable() });
});

// What you said on a call or dictated: a 16 kHz mono WAV in, the words out.
app.post('/api/transcribe', express.raw({ type: 'audio/wav', limit: '4mb' }), async (req, res) => {
  if (!Buffer.isBuffer(req.body) || req.body.length < 44) throw new ValidationError('Send the recording as a WAV');
  try {
    res.json({ text: await transcribe(req.body, voiceMachine(req.query.machine)) });
  } catch (err) {
    res.status(503).json({ error: `Couldn’t transcribe that: ${(err as Error).message}` });
  }
});

app.post('/api/speech', async (req, res) => {
  const { text, voice } = req.body ?? {};
  if (typeof text !== 'string' || !text.trim()) throw new ValidationError('Nothing to say');
  // A caller that interrupts or hangs up drops its request: skip what it was waiting for.
  const gone = new AbortController();
  res.on('close', () => gone.abort());
  try {
    const audio = await synthesize(text, typeof voice === 'string' ? voice : '', gone.signal);
    res.set({ 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' }).send(audio);
  } catch (err) {
    if (!gone.signal.aborted) res.status(503).json({ error: `The voice isn’t available: ${(err as Error).message}` });
  }
});

// Most likely a page from a newer build than this server, which hasn't restarted onto it yet.
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'This page is out of date. Reload to update.' });
});

// --- Web UI ---------------------------------------------------------------------
const webDir = build.webDir;
if (webDir) {
  // Hashed assets can be cached forever; index.html must not be, so a deploy shows up on the next load.
  app.use(
    express.static(webDir, {
      index: 'index.html',
      setHeaders: (res, file) => {
        res.setHeader('Cache-Control', file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    }),
  );
  app.get('/{*splat}', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(webDir, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => {
    res.type('text').send('Web UI not built yet. Run `npm run build`, or use `npm run dev` for development.');
  });
}

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof ValidationError) return void res.status(400).json({ error: err.message });
  if (err instanceof NotFound) return void res.status(404).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: err instanceof Error ? err.message : 'Server error' });
});

const server = app.listen(config.port, config.host, (err?: Error) => {
  if (err) {
    console.error(`Could not listen on ${config.host}:${config.port}: ${err.message}`);
    process.exit(1);
  }
  console.log(`Control centre listening on http://${config.host}:${config.port} (build ${build.id})`);
});

// Exit and let the service manager (launchd, or systemd on Linux) start the new build. Runs still going are interrupted: given a moment
// for their agents to stop, they're marked so, and a reply carries each chat on.
let restarting = false;
function restart(reason: string): void {
  if (restarting) return;
  restarting = true;
  rmSync(RESTART_FLAG, { force: true });
  rmSync(RESTART_WAITING, { force: true });
  const interrupted = runs.interruptAll();
  console.log(`${reason}, exiting so the service starts the new build${interrupted ? ` (interrupted ${interrupted} runs)` : ''}`);
  server.close();
  setTimeout(() => process.exit(0), interrupted ? 1500 : 0);
}

// A deploy asks for a restart; wait until no agent is running (often the one that deployed).
// Meanwhile list the runs it waits for, one per line, for the deploy to print:
// run id, project, title, and "background" for one waiting on background work.
rmSync(RESTART_FLAG, { force: true });
rmSync(RESTART_WAITING, { force: true });
setInterval(() => {
  if (restarting) return;
  if (!existsSync(RESTART_FLAG)) return void rmSync(RESTART_WAITING, { force: true });
  if (runs.activeCount === 0) return restart('Restart requested by a deploy');
  const clean = (s: string) => s.replace(/\s+/g, ' ');
  const lines = runs.liveRuns().map((r) => [r.runId, clean(r.project), clean(r.title), r.background ? 'background' : ''].join('\t'));
  writeFileSync(RESTART_WAITING, `${lines.join('\n')}\n`);
}, 2000).unref();

// A borrowed account goes back once the limit it covered has reset and nothing runs on it.
setInterval(() => checkSwitch((s) => runs.runningOnSwitch(s)), 15000).unref();

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    console.log(`${signal} received, shutting down`);
    server.close();
    process.exit(0);
  });
}
