// Writes the "What changed?" note for a version, so nobody has to: the Claude Code CLI
// on this computer reads the line-by-line changes and the before/after screenshots
// and answers with a one-line note and a fuller description, in plain words for the
// analysts who use the app. Read-only: it runs in an empty temp folder with the Read
// tool only, so it can look at the screenshots and nothing else. Without the CLI, a
// plain summary is built from the changes instead.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { claudeStatus } from './claude.mjs';
import { asText } from './diff.mjs';

const WIN = process.platform === 'win32';

/** A note from the changes alone: always available, never wrong, not very friendly. */
export function plainNote(changes) {
  const fs_ = changes.files;
  if (!fs_.length) return { summary: '', details: '', by: 'dataapp' };
  const name = (f) => f.path.replace(/^Packages\/[^/]+\/content\//, '').replace(/^Packages\/[^/]+\//, '');
  const what = (f) => f.status === 'added' ? `added ${name(f)}` : f.status === 'removed' ? `removed ${name(f)}` : `${name(f)}${f.binary ? '' : ` (+${f.plus} −${f.minus})`}`;
  const summary = fs_.length <= 3 ? 'Changed ' + fs_.map(what).join(', ') : `Changed ${fs_.length} files: ${fs_.slice(0, 2).map(what).join(', ')} and ${fs_.length - 2} more`;
  const details = fs_.map((f) => `- ${what(f)}${f.rows ? `: ${f.rows[0]} → ${f.rows[1]} rows` : ''}${f.note ? ` (${f.note})` : ''}`).join('\n');
  return { summary: summary.slice(0, 140), details, by: 'dataapp' };
}

/**
 * { summary, details, by: 'claude' | 'dataapp', error? }. `shots` are { before, after } PNG
 * paths (either may be missing). Never throws: a failure falls back to plainNote.
 */
export async function writeNote(app, changes, shots = {}, { timeoutMs = 150000 } = {}) {
  const plain = plainNote(changes);
  if (!changes.files.length) return plain;
  const st = await claudeStatus();
  if (!st.ok) return { ...plain, error: 'Claude Code isn\'t installed, so this note was built from the file changes.' };

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dataapp-note-'));
  const pics = [];
  for (const [k, p] of Object.entries(shots)) if (p && fs.existsSync(p)) { const to = path.join(work, `${k}.png`); fs.copyFileSync(p, to); pics.push({ k, file: to }); }
  const diff = asText(changes.files);
  const prompt = [
    `You're writing the version note for a Tableau data app called "${app.name}" (a custom visualization that runs inside a Tableau workbook).`,
    `The people who read these notes are analysts and data people, not software developers. They use the version list to understand what each version did and to decide whether to go back to an older one.`,
    ``,
    changes.base ? `This version replaces ${changes.base.version}${changes.base.note ? ` ("${changes.base.note}")` : ''}.` : `This is the first version that has a note.`,
    pics.length ? `Screenshots, read them with the Read tool before writing: ${pics.map((p) => `${p.k === 'before' ? 'how it looked before' : 'how it looks now'}: ${p.file}`).join('; ')}.` : '',
    ``,
    `The exact changes (unified diff; file paths are inside the workbook package):`,
    diff,
    ``,
    `Write two things:`,
    `1. summary: one line, at most 100 characters, saying what a viewer of the app would notice. Lead with the visible effect, not the file. No trailing period.`,
    `2. details: 2 to 6 short bullet lines ("- " each) in plain words. Say what changed in what people see or how the app behaves, then anything about data or speed. Mention a file name only when it helps. If the screenshots show a visible difference, describe it. Don't guess at intent; don't praise the change.`,
    ``,
    `Answer with only this JSON and nothing else: {"summary": "...", "details": "- ...\\n- ..."}`,
  ].filter((l) => l !== '').join('\n');

  const args = ['-p', '--output-format', 'json', '--allowedTools', 'Read', '--disallowedTools', 'Bash,Edit,Write,MultiEdit,WebFetch,WebSearch,Task,NotebookEdit,Glob,Grep'];
  // the temp folder is os.tmpdir() + a random suffix, never user text; quoted for the Windows shell
  if (pics.length) args.push('--add-dir', WIN ? `"${work}"` : work);
  try {
    const out = await new Promise((resolve, reject) => {
      const child = spawn('claude', args, { cwd: work, shell: WIN, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      let so = '', se = '';
      const t = setTimeout(() => { if (WIN) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); else child.kill('SIGTERM'); reject(new Error('took too long')); }, timeoutMs);
      child.stdout.on('data', (d) => (so += d));
      child.stderr.on('data', (d) => (se += d));
      child.on('error', (e) => { clearTimeout(t); reject(e); });
      child.on('close', (code) => { clearTimeout(t); code === 0 ? resolve(so) : reject(new Error(se.trim().split('\n').pop() || `claude exited with code ${code}`)); });
      child.stdin.end(prompt);
    });
    const res = JSON.parse(out);
    const text = String(res.result || '');
    const m = text.match(/\{[\s\S]*\}/);
    const j = m ? JSON.parse(m[0]) : null;
    if (!j || !j.summary) throw new Error('no note in the answer');
    return { summary: String(j.summary).trim().slice(0, 140), details: String(j.details || '').trim().slice(0, 3000), by: 'claude' };
  } catch (e) {
    return { ...plain, error: `Claude couldn't write the note (${e.message}), so this one was built from the file changes.` };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
