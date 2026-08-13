import { nativeImage,clipboard, dialog, BrowserWindow, app} from "electron";
import { dispatcher } from "./dispatcher"
import iconv from 'iconv-lite'
import fs from 'fs';
import path from 'path'
import os from 'os'
import { machineIdSync } from 'node-machine-id'
import { Controller, CoreError } from '../../core-ts/src/controller'

export enum RegisterState {eTry, eTryEnd, eRegister}

class Platform implements IPlatform {
  id = "platform";
  client: BrowserWindow
  args: string[] = []

  constructor() {
    dispatcher.registerEx(this.id, 'createBackend', ()=>this.createBackend())
    dispatcher.registerEx(this.id, 'saveImageToClipboard', this.saveImageToClipboard.bind(this))
    dispatcher.registerEx(this.id, 'showOpenDialog', this.showOpenDialog.bind(this))
    dispatcher.registerEx(this.id, 'showSaveDialog', this.showSaveDialog.bind(this))
    dispatcher.registerEx(this.id, 'readClipboardToFile', this.readClipboardToFile.bind(this))
    dispatcher.registerEx(this.id, 'getFilesUnderFolder', this.getFilesUnderFolder.bind(this))
    dispatcher.registerEx(this.id, 'writeFile', this.writeFile.bind(this))
    dispatcher.registerEx(this.id, 'readFile', this.readFile.bind(this))
    dispatcher.registerEx(this.id, 'saveTextToClipboard', this.saveTextToClipboard.bind(this))
    dispatcher.registerEx(this.id, 'isFile', this.isFile.bind(this))
    dispatcher.registerEx(this.id, 'getCmdlineArgs', this.getCmdlineArgs.bind(this))
    dispatcher.registerEx(this.id, 'openDevTool', this.openDevTool.bind(this))
  }
  openDevTool() {
    this.client.webContents.openDevTools()
  }
  async getCmdlineArgs(): Promise<string[]> {
    return this.args
  }
  async isFile(path: string): Promise<boolean> {
    const stat = await fs.promises.stat(path)
    return stat.isFile()
  }
  saveTextToClipboard(text: string) {
    clipboard.writeText(text)
  }
  async readFile(path: string): Promise<string> {
    return fs.promises.readFile(path, {encoding: 'utf8'})
  }
  async writeFile(path: string, data: string): Promise<string> {
    try {
      await fs.promises.writeFile(path, data, {encoding: 'utf-8'});
      return "";
    } catch (error) {
      console.error('writeFile', path, error)
      return error.message;
    }
  }
  async getFilesUnderFolder(folder: string): Promise<string[]> {
    const files = fs.readdirSync(folder);
    const fileNames = files.filter(file => fs.statSync(path.join(folder, file)).isFile()).map(file => path.basename(file));
    const sortedFileNames = fileNames.sort((a, b) => {
        const aStat = fs.statSync(path.join(folder, a));
        const bStat = fs.statSync(path.join(folder, b));
        return aStat.mtimeMs - bStat.mtimeMs;
    });
    return sortedFileNames;
  }
  async readClipboardToFile(): Promise<string> {
    const clipboardText = clipboard.readText();
    const filePath = path.join(os.tmpdir(), `clipboard_${Date.now()}.txt`);
    fs.writeFileSync(filePath, clipboardText);
    return filePath;
  }
  showOpenDialog(options: any): Promise<OpenFileDialogResult> {
    return dialog.showOpenDialog(this.client, options)
  }
  showSaveDialog(options: any): Promise<SaveFileDialogResult> {
    return dialog.showSaveDialog(this.client, options)
  }
  saveImageToClipboard(imgData: string) {
    const image = nativeImage.createFromDataURL(imgData);
    clipboard.writeImage(image);
  }
  createBackend(): IBackend {
    return new Backend()
  }

  sendToClient(channel: string, ...args: any[]): void {
    this.client.webContents.send('ipc', channel, ...args)
  }
}

// In-process backend: no child process, no JSON-lines, no base64. Calls the
// Controller handlers directly with plain JS values. The C++ core (and the
// JSON wire protocol / base64 marshalling it required) has been removed — the
// core logic lives in core-ts/src and is bundled into dist-electron/main by vite.
//
// Encoding: patterns/lines are turned into byte-strings (latin1, 1 char = 1 byte)
// so regex offsets stay byte offsets — matching the behaviour the C++ core had.
// Paths are plain strings (Node fs uses Unicode APIs, so non-ASCII paths work
// without the old gbk/ANSI transcoding).
class Backend implements IBackend , IBackendParcel{
  static instanceCount: number = 0;

  id: string

  logEncoding: string = 'utf-8';

  private controller = new Controller()
  private callback?: IBackendCallback
  private rstate!: InitRegisterResult
  private pollTimer: NodeJS.Timeout | null = null

  constructor() {
    this.id = `Backend${Backend.instanceCount++}`;

    dispatcher.registerEx(this.id, 'setListener', (callbackName: string)=>{
      this.setListener((arg)=>{
        platform.sendToClient(callbackName, arg)
      })
    })
    dispatcher.registerEx(this.id, 'openFile', this.openFile.bind(this))
    dispatcher.registerEx(this.id, 'start', this.start.bind(this))
    dispatcher.registerEx(this.id, 'getLines', this.getLines.bind(this))
    dispatcher.registerEx(this.id, 'setLogEncoding', this.setLogEncoding.bind(this))
    dispatcher.registerEx(this.id, 'syncLogs', this.syncLogs.bind(this))
    dispatcher.registerEx(this.id, 'filter', this.filter.bind(this))
    dispatcher.registerEx(this.id, 'dispose', this.dispose.bind(this))
    dispatcher.registerEx(this.id, 'mapLine', this.mapLine.bind(this))
    dispatcher.registerEx(this.id, 'search', this.search.bind(this))
    dispatcher.registerEx(this.id, 'mapOffsetFromLog', this.mapOffsetFromLog.bind(this))
    dispatcher.registerEx(this.id, 'testSyntax', this.testSyntax.bind(this))
    dispatcher.registerEx(this.id, 'setLineSegment', this.setLineSegment.bind(this))
    dispatcher.registerEx(this.id, 'openProcess', this.openProcess.bind(this))
    dispatcher.registerEx(this.id, 'openMultiFile', this.openMultiFile.bind(this))
    dispatcher.registerEx(this.id, 'exportLog', this.exportLog.bind(this))
    dispatcher.registerEx(this.id, 'clearLog', this.clearLog.bind(this))
    dispatcher.registerEx(this.id, 'getRegisterState', this.getRegisterState.bind(this))
    dispatcher.registerEx(this.id, 'doRegister', this.doRegister.bind(this))
  }

  doRegister(arg: DoRegisterArg): Promise<DoRegisterResult> {
    return Promise.resolve(this.controller.doRegister(arg.orderId))
  }

  getRegisterState(): Promise<InitRegisterResult> {
      return Promise.resolve(this.rstate)
  }

  async clearLog(_arg:{ logId: number }): Promise<void> {
    try { this.controller.clearLog() }
    catch (e) { throw (e instanceof CoreError ? e.why : String(e)) }
  }

  async exportLog(arg: ExportLogArg): Promise<any> {
    try {
      await this.controller.exportLog(arg.logId, arg.path, arg.from, arg.to, arg.all)
    } catch (e) { throw (e instanceof CoreError ? e.why : String(e)) }
  }

  async openMultiFile(arg: OpenFolderArg): Promise<OpenLogResult> {
    try { return await this.controller.openMultiFile(arg.files) }
    catch (e) { throw (e instanceof CoreError ? e.why : String(e)) }
  }

  async openProcess(arg: OpenProcessArg): Promise<OpenLogResult> {
    try { return await this.controller.openProcess(arg.process, arg.cache) }
    catch (e) { throw (e instanceof CoreError ? e.why : String(e)) }
  }

  async setLineSegment(arg: SetLineSegmentArg): Promise<void> {
    const pattern = this.encodeByteStr(arg.pattern)
    try { this.controller.setLineSegment(pattern, arg.caseSense, arg.segs as any) }
    catch (e) { throw (e instanceof CoreError ? e.why : String(e)) }
  }

  async testSyntax(arg: TestSyntaxArg): Promise<TestSyntaxResult> {
    const pattern = this.encodeByteStr(arg.pattern)
    const lines = arg.lines.map((l) => this.encodeByteStr(l))
    try { return this.controller.testSyntax(pattern, lines, arg.caseSense) }
    catch (e) { throw (e instanceof CoreError ? e.why : String(e)) }
  }

  mapOffsetFromLog(line: string, values:LineRegion[]):LineRegion[] {
    const buf = iconv.encode(line, this.logEncoding)
    return values.map(({offset, length})=>{
      return {
        offset: iconv.decode(buf.slice(0, offset), this.logEncoding).length,
        length: iconv.decode(buf.slice(offset, offset+length), this.logEncoding).length
      }
    })
  }

  async search(arg: SearchArg): Promise<SearchResult> {
    const pattern = iconv.encode(arg.pattern, this.logEncoding)
    try {
      return await this.controller.search(
        arg.logId, arg.fromLine, arg.fromChar, arg.toLine,
        arg.reverse, arg.regex, pattern, arg.caseSense
      )
    } catch (e) { throw (e instanceof CoreError ? e.why : String(e)) }
  }

  async mapLine(arg: { logId: number; index: number; }): Promise<MapLineResult> {
    return { lines: this.controller.mapLine(arg.logId, arg.index) }
  }

  async filter(arg: FilterArg): Promise<OpenLogResult> {
    const pattern = iconv.encode(arg.pattern, this.logEncoding)
    try {
      return await this.controller.filter(arg.logId, pattern, arg.regex, arg.caseSense, arg.reverse)
    } catch (e) { throw (e instanceof CoreError ? e.why : String(e)) }
  }

  dispose() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    this.controller.dispose()
    dispatcher.unregisterAll(this.id)
  }

  async start() {
    const pathSeparator = process.platform=='win32'?'\\':'/'
    const loginsightDir = app.getPath('home')+pathSeparator+'.loginsight'+pathSeparator
    if (!fs.existsSync(loginsightDir)) {
      fs.mkdirSync(loginsightDir)
    }
    // Register (always eRegistered — the licensing/try logic is disabled) and
    // start the 50ms poll that surfaces file-tailing / process-exit events.
    this.rstate = this.controller.initRegister(machineIdSync(), loginsightDir)
    this.pollTimer = setInterval(() => {
      const a = this.controller.consumeAttrs()
      if (a.rangeChanged) this.callback && this.callback({cmd: 'rangeChanged'})
      if (a.disconnected) this.callback && this.callback({cmd: 'disconnected'})
    }, 50)
    if (this.pollTimer.unref) this.pollTimer.unref()
  }

  // ---- encoding helpers ----

  /** JS string -> logEncoding bytes as a latin1 byte-string (1 char = 1 byte). */
  private encodeByteStr(s: string): string {
    return iconv.encode(s, this.logEncoding).toString('latin1')
  }
  /** logEncoding byte buffer -> JS string. */
  private decodeContent(buf: Buffer): string {
    return iconv.decode(buf, this.logEncoding)
  }

  setLogEncoding(encoding: string) {
    this.logEncoding = encoding
  }

  async openFile(arg: {path: string}): Promise<OpenLogResult> {
    try { return await this.controller.openFile(arg.path) }
    catch (e) { throw (e instanceof CoreError ? e.why : String(e)) }
  }

  async getLines(arg: {logId: number, range: LogRange}): Promise<GetLinesResult> {
    try {
      const r = await this.controller.getLines(arg.logId, arg.range.begin, arg.range.end)
      return {
        lines: r.lines.map((l) => ({
          line: l.line,
          index: l.index,
          content: this.decodeContent(l.content),
          segs: l.segs,
        })),
      }
    } catch (e) { throw (e instanceof CoreError ? e.why : String(e)) }
  }

  async syncLogs(): Promise<SyncLogsResult> {
    return { ranges: await this.controller.syncLogs() }
  }

  setListener(callback: IBackendCallback): void {
    this.callback = callback
  }
}

export const platform = new Platform()