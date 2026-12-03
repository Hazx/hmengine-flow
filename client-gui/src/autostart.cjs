'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { run } = require('./process.cjs');
const xml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const desktopQuote = s => '"' + s.replace(/%/g, '%%').replace(/[\\"`$]/g, '\\$&') + '"';
class Autostart {
  constructor(key, executable) { this.id = `net.hazx.hmflow.${key}`; this.executable = executable; }
  file() {
    return process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'LaunchAgents', this.id + '.plist')
      : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'autostart', this.id + '.desktop');
  }
  async enabled() {
    if (process.platform === 'win32') { try { await run('reg.exe', ['query','HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run','/v',this.id]); return true; } catch { return false; } }
    return fs.existsSync(this.file());
  }
  async set(enabled) {
    if (process.platform === 'win32') {
      if (enabled) await run('reg.exe', ['add','HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run','/v',this.id,'/t','REG_SZ','/d',`"${this.executable}" --background`,'/f']);
      else if (await this.enabled()) await run('reg.exe', ['delete','HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run','/v',this.id,'/f']);
      return;
    }
    const file = this.file();
    if (!enabled) { try { fs.unlinkSync(file); } catch (err) { if (err.code !== 'ENOENT') throw err; } return; }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const content = process.platform === 'darwin'
      ? `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>${this.id}</string><key>ProgramArguments</key><array><string>${xml(this.executable)}</string><string>--background</string></array><key>RunAtLoad</key><true/></dict></plist>`
      : `[Desktop Entry]\nType=Application\nName=HMengine-Flow (${this.id.slice(-6)})\nExec=${desktopQuote(this.executable)} --background\nTerminal=false\nX-GNOME-Autostart-enabled=true\n`;
    fs.writeFileSync(file, content, { mode: 0o600 });
  }
}
module.exports = { Autostart, desktopQuote };
