/**
 * @duma520/dsh-tg-archiver — 把 tgarchiver（Python CLI）包装成 DSH 原生工具。
 * 纯 JS、零构建：本机没有 DSH 源码 checkout，也解析不到 tsc（dev_build_plugin 直接报错），
 * 沿用 dsh-composer-butler 的「手写 ESM + ctx.tools.register 纯对象」路线。
 * 配置：插件目录 settings.json（实时落盘）→ 环境变量 TGARCHIVER_HOME / TG_PYTHON。
 *
 * 0.1.0 起同时支持两份安装，主程序按目录里实际存在的文件判定：
 *   private → tgdl.py        （无 --limit；selector 默认 tag；name-mode 默认 orig）
 *   public  → tgarchiver.py  （有 --limit；selector 默认 caption；name-mode 默认 caption）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SETTINGS = path.join(ROOT, 'settings.json')

export const name = '@duma520/dsh-tg-archiver'
export const inject = ['tools']

function settings() {
  let s = {}
  try { s = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')) } catch { s = {} }
  const home = s.tgHome || process.env.TGARCHIVER_HOME || process.env.TG_BATCH_DOWNLOAD_HOME || ''
  const python = s.pythonPath || process.env.TG_PYTHON || 'python'
  const state = s.stateDir || (home ? path.join(home, 'state') : '')
  return { home, python, state }
}

/** 判是哪一份安装：private 用 tgdl.py，public 用 tgarchiver.py。 */
function edition(home) {
  if (!home) return { edition: null, main: null }
  if (fs.existsSync(path.join(home, 'tgdl.py'))) return { edition: 'private', main: 'tgdl.py' }
  if (fs.existsSync(path.join(home, 'tgarchiver.py'))) return { edition: 'public', main: 'tgarchiver.py' }
  return { edition: null, main: null }
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null }
}

function fmtBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = Number(n) || 0
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++ }
  return (i === 0 ? String(Math.round(v)) : v.toFixed(i === 1 ? 0 : 2)) + ' ' + u[i]
}

function speedLabel(bps) {
  const b = Number(bps) || 0
  const tiers = [[10 * 1024, '很慢'], [300 * 1024, '偏慢'], [1024 * 1024, '一般'], [3 * 1024 * 1024, '良好'], [Infinity, '很快']]
  return fmtBytes(b) + '/s · ' + tiers.find(([t]) => b < t)[1]
}

function tailLines(p, n) {
  try {
    const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean)
    return lines.slice(-(n || 6))
  } catch { return [] }
}

const NO_HOME = '未配置工具目录：在插件目录 settings.json 写 {"tgHome": "<tgarchiver 安装目录>"}，或设环境变量 TGARCHIVER_HOME。'

function runPy(python, argv, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const p = spawn(python, argv, {
      cwd, windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    let out = ''
    const t = setTimeout(() => { try { p.kill() } catch (e) { /* noop */ } }, timeoutMs)
    p.stdout.on('data', (b) => { out += String(b) })
    p.stderr.on('data', (b) => { out += String(b) })
    p.on('error', (e) => { clearTimeout(t); resolve({ code: null, out: out + e.message }) })
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out }) })
  })
}

/** 解析出可执行的主程序路径；失败时返回错误文案。 */
function resolveCli() {
  const s = settings()
  if (!s.home) return { err: NO_HOME }
  const { edition: ed, main } = edition(s.home)
  if (!main) {
    return {
      err: '工具目录里既没有 tgdl.py 也没有 tgarchiver.py：' + s.home +
        '\n请把 settings.json 的 tgHome 改成真实安装目录（私有版入口 tgdl.py，开源版入口 tgarchiver.py）。',
    }
  }
  return { s, ed, cli: path.join(s.home, main) }
}

async function runCli(argv, timeoutMs) {
  const r = resolveCli()
  if (r.err) return { code: null, out: r.err }
  return runPy(r.s.python, ['-u', r.cli, ...argv], r.s.home, timeoutMs)
}

/** 私有版把进度文件里的在飞分片放在 __parts 目录，公开版放 progress 的键里。 */
function inflightCount(s, job, prog) {
  const keys = Object.keys(prog || {}).filter((k) => k !== '#names')
  if (keys.length) return keys.length
  const parts = path.join(s.outDir || '', '__parts')
  try {
    if (fs.existsSync(parts)) return fs.readdirSync(parts).filter((f) => f.includes(job)).length
  } catch { /* noop */ }
  return 0
}

function statusText(job) {
  const s = settings()
  if (!s.state) return NO_HOME
  const jobsDir = path.join(s.state, 'jobs')
  const names = fs.existsSync(jobsDir)
    ? fs.readdirSync(jobsDir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5))
    : []
  const { edition: ed, main } = edition(s.home)
  const head = main ? '安装：' + ed + '（' + main + '）· 目录 ' + s.home : NO_HOME

  if (!job) {
    if (!names.length) return head + '\n还没有任务。用 tg_archive_new 建一个（需要频道 + 输出目录）。'
    const rows = names.map((n) => {
      const jj = readJson(path.join(jobsDir, n + '.json')) || {}
      const sp = readJson(path.join(s.state, n + '_speed.json'))
      const done = readJson(path.join(s.state, n + '_done.json')) || {}
      const doneN = Object.keys(done).length
      if (!sp) return '- ' + n + '：尚未运行（台账 ' + doneN + ' 条，输出 ' + (jj.out_dir || '?') + '）'
      const stale = sp.ts ? (Date.now() - new Date(String(sp.ts).replace(' ', 'T')).getTime()) / 1000 : NaN
      const flag = Number.isFinite(stale) && stale > 60 ? ' [已停]' : ' [运行中]'
      return '- ' + n + flag + '：' + speedLabel(sp.bps) + '，台账 ' + doneN + ' 条，本次累计 ' +
        (sp.session_mb ?? '?') + ' MB，线路 ' + (sp.proxy ?? '?')
    })
    return head + '\n任务（' + names.length + '）：\n' + rows.join('\n')
  }

  const jj = readJson(path.join(jobsDir, job + '.json')) || {}
  const sp = readJson(path.join(s.state, job + '_speed.json'))
  const prog = readJson(path.join(s.state, job + '_progress.json')) || {}
  const done = readJson(path.join(s.state, job + '_done.json')) || {}
  const doneN = Object.keys(done).length
  const out = [head, '任务 ' + job + '：' + (jj.channel || '?') + ' → ' + (jj.out_dir || '?')]
  out.push('参数：selector=' + (jj.selector ?? '?') + ' workers=' + (jj.workers ?? '?') +
    ' seg_mb=' + (jj.seg_mb ?? '?') + ' chunk_kb=' + (jj.chunk_kb ?? '?'))

  if (sp) {
    out.push('速度：' + speedLabel(sp.bps) + '（' + (sp.mbps ?? 0) + ' MB/s）')
    out.push('本次累计：' + (sp.session_mb ?? 0) + ' MB，失败计数 ' + (sp.fail ?? 0))
    if (sp.current) out.push('当前：' + sp.current)
    out.push('线路：' + (sp.proxy ?? '?') + '，加密：' + (sp.crypto ?? '?'))
    out.push('遥测时间：' + (sp.ts ?? '?'))
    const age = sp.ts ? (Date.now() - new Date(String(sp.ts).replace(' ', 'T')).getTime()) / 1000 : NaN
    if (Number.isFinite(age) && age > 60) out.push('警告：遥测已过期 ' + Math.round(age) + ' 秒 —— 下载进程可能已退出')
  } else {
    out.push('还没有遥测（可能从未运行）。')
  }

  out.push('台账：' + doneN + ' 条已完成（state/' + job + '_done.json）')
  const nf = inflightCount({ ...s, outDir: jj.out_dir }, job, prog)
  if (nf) out.push('在飞分片：' + nf + ' 个')
  const log = tailLines(path.join(s.state, job + '.log'), 6)
  if (log.length) out.push('最近日志：\n' + log.map((l) => '  ' + l).join('\n'))
  return out.join('\n')
}

export function apply(ctx) {
  ctx.effect(() => ctx.tools.register({
    name: 'tg_archive_env',
    description: '自检 tgarchiver 运行环境（安装目录 / 主程序 / Python / telethon / cryptg / 登录会话）。',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() {
      const s = settings()
      // 自检脚本优先用 skill 里的（会按 TGARCHIVER_HOME → 私有版 → 公开版 自动定位）
      const cands = [
        path.join(s.home || '', 'skill', 'tgarchiver', 'scripts', 'check_env.py'),
        path.join(os.homedir(), '.dsh', 'skills', 'tgarchiver', 'scripts', 'check_env.py'),
      ].filter(Boolean)
      const chk = cands.find((p) => fs.existsSync(p))
      if (chk) {
        const r = await runPy(s.python, [chk], s.home || ROOT, 60000)
        return r.out.trim() + '\n（来自 ' + chk + '）'
      }
      const { edition: ed, main } = edition(s.home)
      return ['工具目录：' + (s.home || '未配置'), '主程序：' + (main || '未找到') + (ed ? '（' + ed + '）' : ''),
        'Python：' + s.python, '状态目录：' + (s.state || '未配置'),
        '未找到 check_env.py，只能列路径。', NO_HOME].join('\n')
    },
  }), 'dsh-tg-archiver: env')

  ctx.effect(() => ctx.tools.register({
    name: 'tg_archive_status',
    description: '读下载进度与速度（省略 job 则列出全部任务）。台账条数来自 state/<job>_done.json。',
    parameters: { job: { type: 'string', description: '任务名；留空列全部' } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(args) { return statusText(args && args.job) },
  }), 'dsh-tg-archiver: status')

  ctx.effect(() => ctx.tools.register({
    name: 'tg_archive_index',
    description: '扫频道索引，返回命中条数与总体积（不下载）。',
    parameters: { job: { type: 'string', required: true, description: '任务名' } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(args) {
      const r = await runCli(['index', args.job], 3600000)
      return 'exit=' + r.code + '\n' + r.out.split(/\r?\n/).filter(Boolean).slice(-14).join('\n')
    },
  }), 'dsh-tg-archiver: index')

  ctx.effect(() => ctx.tools.register({
    name: 'tg_archive_run',
    description: '启动或停止后台下载进程（start 立即返回，进度用 tg_archive_status 看）。',
    parameters: {
      job: { type: 'string', required: true, description: '任务名' },
      action: { type: 'string', description: 'start（默认）或 stop' },
      limit: { type: 'number', description: '只处理前 N 个文件（仅开源版支持）' },
    },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(args) {
      const r = resolveCli()
      if (r.err) return r.err
      const { s, ed, cli } = r
      const act = (args && args.action) || 'start'
      const pidFile = path.join(s.state || '', args.job + '_run.pid')

      if (act === 'stop') {
        const pid = Number((readJson(pidFile) || {}).pid || 0)
        if (!pid) return '没有记录到运行中的进程（' + pidFile + ' 不存在或为空）'
        spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref()
        fs.rmSync(pidFile, { force: true })
        return '已请求结束进程树 pid=' + pid
      }

      // 已有进程在跑就别再起一个：两个进程抢同一个 session 会 database is locked
      const oldPid = Number((readJson(pidFile) || {}).pid || 0)
      if (oldPid) {
        try { process.kill(oldPid, 0); return '任务 ' + args.job + ' 已有进程在跑（pid=' + oldPid + '）。要重启先 action=stop。' }
        catch { fs.rmSync(pidFile, { force: true }) }
      }

      const { edition: curEd } = edition(s.home)
      if (curEd !== 'private' && curEd !== 'public') return NO_HOME

      fs.mkdirSync(s.state, { recursive: true })
      const logFile = path.join(s.state, args.job + '_run.log')
      const fd = fs.openSync(logFile, 'a')
      const argv = ['-u', cli, 'run', args.job]
      const notes = []
      if (args.limit) {
        if (ed === 'public') argv.push('--limit', String(args.limit))
        else notes.push('提示：私有版 tgdl.py run 不支持 --limit，已忽略该参数。')
      }
      const p = spawn(s.python, argv, {
        cwd: s.home, detached: true, windowsHide: true, stdio: ['ignore', fd, fd],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      })
      p.unref()
      fs.writeFileSync(pidFile, JSON.stringify({ pid: p.pid, at: new Date().toISOString(), main: path.basename(cli) }))
      return ['已启动 pid=' + p.pid + '（' + ed + ' / ' + path.basename(cli) + '）', '日志 ' + logFile,
        '首轮建连约 10~30 秒后 tg_archive_status 才有数据。', ...notes].join('\n')
    },
  }), 'dsh-tg-archiver: run')

  ctx.effect(() => ctx.tools.register({
    name: 'tg_archive_new',
    description: '建下载任务（频道 + 输出目录 + 筛选方式）；同名已存在会拒绝。',
    parameters: {
      name: { type: 'string', required: true, description: '任务名' },
      channel: { type: 'string', required: true, description: '@name 或 https://t.me/name' },
      out: { type: 'string', required: true, description: '输出目录，支持 UNC' },
      selector: { type: 'string', description: '私有版默认 tag（tag/keyword/all）；开源版默认 caption' },
      nameMode: { type: 'string', description: '私有版默认 orig；开源版默认 caption（caption/orig/msgid）' },
      keywords: { type: 'string', description: 'selector=keyword 时用，逗号分隔' },
      workers: { type: 'number', description: '并发数，默认 8（实测超过 12 反而变慢）' },
    },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(args) {
      const r = resolveCli()
      if (r.err) return r.err
      const { ed } = r
      // 两版参数名不同：私有版 selector 只能 tag/keyword/all，开源版有 caption
      const selDefault = ed === 'private' ? 'tag' : 'caption'
      const nmDefault = ed === 'private' ? 'orig' : 'caption'
      const argv = ['new', '--name', args.name, '--channel', args.channel, '--out', args.out,
        '--selector', args.selector || selDefault, '--name-mode', args.nameMode || nmDefault]
      if (args.keywords) argv.push('--keywords', args.keywords)
      if (args.workers) argv.push('--workers', String(args.workers))
      const res = await runCli(argv, 120000)
      const body = res.out.split(/\r?\n/).filter(Boolean).slice(-10).join('\n')
      return 'exit=' + res.code + '（' + ed + '）\n' + body +
        (res.code === 0 ? '\n下一步：tg_archive_index 看命中多少，再 tg_archive_run 开下。' : '')
    },
  }), 'dsh-tg-archiver: new')
}
