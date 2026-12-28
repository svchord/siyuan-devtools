/**
 * 场景：渲染状态/中途短暂裁剪时间线/历史帧/视觉帧/原生 MP4/动画控制/CPU 节流/真实 trace 分析。
 * 全部通过 MCP 协议调用真实 Chrome（临时 fixture 页，不依赖思源客户端），在 --fixture-only 下运行并计入工具覆盖。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { validateUnsupportedScreencast } from './context.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const scenario = {
  name: 'fixture-render',
  description: '夹具页：中途裁剪时间线/历史帧/视觉帧/MP4/动画控制/CPU 节流/trace 与自定义轨分析',
  async run(ctx) {
    const { json, jsonStructured, call, expectError, tempDir, fixtureUrl } = ctx;
    const visualIndexesToClean = [];
    const labUrl = new URL('/render-lab.html', fixtureUrl).href;

    const created = await json('new_page', { target: 'browser', url: labUrl, frontend: 'desktop' });
    const pageId = created.page.pageId;
    await json('navigate_page', { pageId, type: 'url', url: labUrl });

    // ── 1. 即时可见性诊断（不 settle、不滚动） ──
    const menuDiag = await jsonStructured('get_visibility_diagnostics', { pageId, selector: '#moving-menu' });
    assert.equal(menuDiag.ok, true);
    assert.equal(menuDiag.visible, true);
    assert.equal(menuDiag.intersectionRatio, 1);
    assert.equal(menuDiag.clippedEdges.bottom, 0);
    assert.equal(menuDiag.occlusion.heuristic, true);
    assert.ok(menuDiag.boundingBox.width > 0);
    // 无任何覆盖时绝不把后方父容器/背景报成遮挡（原 bug 误报 occludedRatio:1、occluders:[div#wrap]）
    assert.equal(menuDiag.occlusion.occludedPoints, 0);
    assert.equal(menuDiag.occlusion.occludedRatio, 0);

    // 放置真实覆盖层 -> 检出遮挡且只报前方覆盖层（不含后方祖先 menu-clip），移除后恢复 0
    await json('evaluate_script', {
      pageId,
      waitForStableDom: false,
      function: `() => {
        const r = document.getElementById('moving-menu').getBoundingClientRect();
        const ov = document.createElement('div');
        ov.id = 'syd-cover-overlay';
        ov.style.cssText = 'position:fixed;z-index:99999;background:rgb(255,0,0);left:' + (r.left + 4) + 'px;top:' + (r.top + 4) + 'px;width:' + (r.width - 8) + 'px;height:' + (r.height - 8) + 'px;';
        document.body.appendChild(ov);
        return true;
      }`,
    });
    const coveredDiag = await json('get_visibility_diagnostics', { pageId, selector: '#moving-menu' });
    assert.ok(coveredDiag.occlusion.occludedPoints > 0 && coveredDiag.occlusion.occludedRatio > 0.5, JSON.stringify(coveredDiag.occlusion));
    assert.ok(coveredDiag.occlusion.occluders.some((s) => s.includes('syd-cover-overlay')));
    assert.ok(!coveredDiag.occlusion.occluders.some((s) => s.includes('menu-clip')));
    await json('evaluate_script', { pageId, waitForStableDom: false, function: `() => { document.getElementById('syd-cover-overlay')?.remove(); return true; }` });
    const uncoveredAgain = await json('get_visibility_diagnostics', { pageId, selector: '#moving-menu' });
    assert.equal(uncoveredAgain.occlusion.occludedPoints, 0);

    // absolute 子元素 cb 为视口时逃离 static overflow:hidden 祖先，clippedEdges 不报错；越出视口的 52px 目标裁剪量 clamp 到 52
    const absDiag = await json('get_visibility_diagnostics', { pageId, selector: '#abs-esc' });
    assert.equal(absDiag.clippedEdges.right, 0);
    assert.equal(absDiag.intersectionRatio, 1);
    await json('evaluate_script', {
      pageId,
      waitForStableDom: false,
      function: `() => {
        const d = document.createElement('div');
        d.id = 'vp-out-52';
        d.style.cssText = 'position:fixed;left:' + (window.innerWidth + 80) + 'px;top:20px;width:52px;height:20px;background:#000;';
        document.body.appendChild(d);
        return true;
      }`,
    });
    const vpOut = await json('get_visibility_diagnostics', { pageId, selector: '#vp-out-52' });
    assert.equal(vpOut.intersectionRatio, 0);
    assert.equal(vpOut.viewportClippedEdges.right, 52, `viewport cut should clamp to target width 52, got ${vpOut.viewportClippedEdges.right}`);
    await json('evaluate_script', { pageId, waitForStableDom: false, function: `() => { document.getElementById('vp-out-52')?.remove(); return true; }` });

    const snap = await call('take_snapshot', { pageId, maxElements: 80 });
    const snapText = (snap.content ?? []).filter((i) => i.type === 'text').map((i) => i.text).join('\n');
    const menuLine = snapText.split('\n').find((line) => line.includes('菜单项')) ?? '';
    const menuUid = /\[uid=(\d+_\d+)\]/.exec(menuLine)?.[1];
    assert.ok(menuUid, `snapshot should expose uid for #moving-menu: ${menuLine}`);
    const uidDiag = await json('get_visibility_diagnostics', { pageId, uid: menuUid, includeAncestors: true });
    assert.ok(uidDiag.boundingBox.width > 0 && Array.isArray(uidDiag.ancestors));

    // 状态错误：无录制时 stop / 未知 recordingId
    await expectError('render_stop_recording', { pageId }, 'RENDER_NOT_RECORDING');
    await expectError('get_render_frame', { pageId, recordingId: 'rec-not-exist', timeMs: 0 }, 'RECORDING_NOT_FOUND');

    // ── 2. 两个中途短暂裁剪峰 + 结束后 DOM 恢复 + 视觉帧 opt-in ──
    const recStart = await json('render_start_recording', {
      pageId,
      targets: [{ selector: '#moving-menu' }],
      include: ['geometry', 'visibility', 'clipping', 'animations', 'screenshots'],
      maxDuration: 8000,
    });
    assert.equal(recStart.recording, true);
    assert.equal(recStart.targets[0].initialCount, 1);
    assert.ok(recStart.recordingId);

    // 录制期间重复 start 报稳定错误码
    await expectError('render_start_recording', { pageId, targets: [{ selector: '#moving-menu' }] }, 'RENDER_ALREADY_RECORDING');

    // 通过 MCP click 触发（同时验证交互标记记录）
    await json('click', { pageId, selector: '#trigger-menu' });
    await sleep(1600);

    // 录制期间也可以 get_render_frame 查询已采集样本；结束后 DOM 已恢复为无裁剪
    const diagAfter = await json('get_visibility_diagnostics', { pageId, selector: '#moving-menu' });
    assert.equal(diagAfter.visible, true);
    assert.equal(diagAfter.clippedEdges.right, 0);

    const recStop = await jsonStructured('render_stop_recording', { pageId });
    assert.equal(recStop.ok, true);
    assert.equal(recStop.recording, false);
    assert.ok(recStop.samplesFilePath.endsWith('.json.gz'));
    assert.ok(existsSync(recStop.samplesFilePath));
    const gzBuf = readFileSync(recStop.samplesFilePath);
    assert.equal(gzBuf[0], 0x1f, 'render samples file should be real gzip');
    assert.equal(gzBuf[1], 0x8b);
    const unzipped = JSON.parse(zlib.gunzipSync(gzBuf).toString('utf8'));
    assert.ok(Array.isArray(unzipped.frames) && unzipped.frames.length > 20, 'samples file keeps full frame timeline');
    // 未在 include 显式开启 occlusion 时不聚合遮挡事件
    assert.equal(recStop.occlusionEventsTotal, 0);
    assert.equal(recStop.occlusionEventsTruncated, false);
    assert.equal(unzipped.summary.occlusionEventsTotal, 0);

    const rightClips = recStop.events.filter((e) => e.type === 'clipping' && e.edge === 'right');
    assert.ok(rightClips.length >= 2, `expected two discrete clipping peaks, got ${JSON.stringify(rightClips.map((c) => [c.startMs, c.endMs, c.maxClippedPx]))}`);
    for (const clip of rightClips.slice(0, 2)) {
      assert.ok(clip.maxClippedPx > 40, `peak clip px should be significant: ${clip.maxClippedPx}`);
      assert.ok(clip.peakMs >= clip.startMs && clip.peakMs <= clip.endMs);
      assert.ok(clip.minIntersectionRatio < 0.8);
      assert.match(clip.suspectedAncestor.selector, /menu-clip/);
      assert.match(clip.suspectedAncestor.property, /overflow/);
      assert.match(String(clip.suspectedAncestor.value), /hidden/);
    }
    assert.ok(rightClips[0].endMs < rightClips[1].startMs, 'two discrete peaks must not be merged into one');
    // 最后已经恢复：recording 末段靠近末尾的样本不应在裁剪
    const tailTime = Math.min(recStop.durationMs, rightClips[rightClips.length - 1].endMs + 350);

    // DOM 已改变（恢复干净）后，历史峰值查询仍返回当时真实祖先与裁剪量
    const peakFrame = await json('get_render_frame', {
      pageId,
      recordingId: recStop.recordingId,
      timeMs: rightClips[0].peakMs,
    });
    assert.equal(peakFrame.recordingId, recStop.recordingId);
    const peakTarget = peakFrame.targets[0];
    assert.equal(peakTarget.target, '#moving-menu');
    assert.ok(peakTarget.absDeltaMs < 60, `nearest sample delta should be small, got ${peakTarget.absDeltaMs}`);
    assert.ok(Math.abs(peakTarget.sample.clippedEdges.right - rightClips[0].maxClippedPx) < 8,
      `historical clippedEdges.right=${peakTarget.sample.clippedEdges.right} should match event peak=${rightClips[0].maxClippedPx}`);
    assert.ok(peakTarget.sample.clippingAncestors.some((a) => a.selector === rightClips[0].suspectedAncestor.selector));
    assert.ok(peakTarget.sample.computed && typeof peakTarget.sample.computed.overflowX === 'string');

    // 视觉帧 opt-in：get_render_frame 返回最近 JPEG 视觉帧路径与时间偏差
    assert.ok(peakFrame.screenshot && peakFrame.screenshot.filePath, 'opt-in screenshots should give nearest image filePath');
    assert.ok(existsSync(peakFrame.screenshot.filePath));
    assert.ok(statSync(peakFrame.screenshot.filePath).size > 0);
    if (recStop.screenshots?.indexFilePath) visualIndexesToClean.push(recStop.screenshots.indexFilePath);
    assert.equal(typeof peakFrame.screenshot.deltaMs, 'number');
    assert.ok(recStop.screenshots && recStop.screenshots.enabled === true && recStop.screenshots.count > 0);

    // 交互标记只含类型与时间，不含 key 值
    assert.ok(recStop.interactionMarkers.some((m) => m.type === 'click' || m.type === 'pointerdown'));
    assert.ok(recStop.interactionMarkers.every((m) => !('key' in m)));
    assert.ok(recStop.frameStats && recStop.frameStats.frames > 10);

    // 末尾恢复验证与越界报错
    const cleanTail = await json('get_render_frame', { pageId, recordingId: recStop.recordingId, timeMs: tailTime });
    if (tailTime <= recStop.durationMs) {
      assert.equal(cleanTail.targets[0].sample.clippedEdges.right, 0);
    }
    await expectError('get_render_frame', { pageId, recordingId: recStop.recordingId, timeMs: recStop.durationMs + 50_000 }, 'RENDER_TIME_OUT_OF_RANGE');

    // 短暂遮挡（140–180ms 覆盖后移除并恢复干净）：include 显式含 occlusion 时 stop 的 events 直接给出 type:'occlusion' 区间
    const occStart = await json('render_start_recording', {
      pageId,
      targets: [{ selector: '#moving-menu' }],
      include: ['geometry', 'visibility', 'clipping', 'occlusion'],
      maxDuration: 5000,
    });
    const occScriptOk = await json('evaluate_script', {
      pageId,
      waitForStableDom: false,
      format: 'script',
      function: `
        const r = document.getElementById('moving-menu').getBoundingClientRect();
        const ov = document.createElement('div');
        ov.id = 'syd-cover-overlay';
        ov.style.cssText = 'position:fixed;z-index:99999;background:rgb(0,0,0);left:' + (r.left + 4) + 'px;top:' + (r.top + 4) + 'px;width:' + (r.width - 8) + 'px;height:' + (r.height - 8) + 'px;';
        document.body.appendChild(ov);
        await new Promise((res) => setTimeout(res, 180));
        ov.remove();
        await new Promise((res) => setTimeout(res, 260));
        return document.getElementById('syd-cover-overlay') === null;
      `,
    });
    assert.equal(occScriptOk.result, true);
    const occStop = await json('render_stop_recording', { pageId, recordingId: occStart.recordingId });
    assert.ok(occStop.occlusionEventsTotal >= 1, `遮挡覆盖 180ms 移除后应在 stop events 中直接看到遮挡区间：${JSON.stringify(occStop.events.map((e) => e.type))}`);
    assert.equal(occStop.occlusionEventsTruncated, false);
    const occEvents = occStop.events.filter((e) => e.type === 'occlusion');
    assert.ok(occEvents.length >= 1, 'MCP 紧凑预览 events 必须直接保留短暂遮挡事件');
    const occMain = occEvents.reduce((best, e) => (e.maxOccludedRatio > best.maxOccludedRatio ? e : best), occEvents[0]);
    assert.ok(occMain.maxOccludedRatio > 0.5, `峰值遮挡比例应 >0.5：${JSON.stringify(occMain)}`);
    assert.ok(occMain.occluders.some((s) => s.includes('syd-cover-overlay')), `occluders 应含遮挡层而非背景祖先：${JSON.stringify(occMain.occluders)}`);
    assert.ok(!occMain.occluders.some((s) => s.includes('menu-clip')));
    assert.ok(occMain.occludedPoints > 0 && occMain.decidedPoints >= occMain.occludedPoints);
    assert.equal(occMain.heuristic, true);
    assert.ok(occMain.startMs <= occMain.peakMs && occMain.peakMs <= occMain.endMs);
    assert.equal(occMain.targetIndex, 0);

    // get_render_frame 在 peakMs 回查历史遮挡证据（此时遮挡层早已从 DOM 移除），并核对未开 screenshots 的 screenshotNote
    const occPeakFrame = await json('get_render_frame', { pageId, recordingId: occStart.recordingId, timeMs: occMain.peakMs });
    const peakOcc = occPeakFrame.targets[0].sample.occlusion;
    assert.ok(peakOcc && Math.abs(peakOcc.occludedRatio - occMain.maxOccludedRatio) < 0.02,
      `get_render_frame(peakMs) 的 occludedRatio=${peakOcc?.occludedRatio} 应与事件 maxOccludedRatio=${occMain.maxOccludedRatio} 一致`);
    assert.ok(peakOcc.occluders.some((s) => s.includes('syd-cover-overlay')));
    assert.equal(occPeakFrame.screenshot, null);
    assert.match(occPeakFrame.screenshotNote, /未开启 screenshots/);
    const occCleanTime = Math.min(occStop.durationMs, occMain.endMs + 150);
    if (occCleanTime > occMain.endMs) {
      const occCleanFrame = await json('get_render_frame', { pageId, recordingId: occStart.recordingId, timeMs: occCleanTime });
      assert.equal(occCleanFrame.targets[0].sample.occlusion.occludedRatio, 0, '遮挡层移除后恢复样本的 occludedRatio 应为 0');
    }
    const occArchive = JSON.parse(zlib.gunzipSync(readFileSync(occStop.samplesFilePath)).toString('utf8'));
    assert.equal(occArchive.summary.occlusionEventsTotal, occStop.occlusionEventsTotal);
    assert.ok(occArchive.summary.events.filter((e) => e.type === 'occlusion').length === occStop.occlusionEventsTotal);

    // ── 3. 延迟出现、替换、以及 maxDuration 自动冻结 ──
    const lateStart = await json('render_start_recording', {
      pageId,
      targets: [{ selector: '#delayed-item' }],
      maxDuration: 4000,
    });
    assert.equal(lateStart.targets[0].initialCount, 0, 'selector 允许开始时 0 命中');
    await json('click', { pageId, selector: '#spawn-delayed' });
    await sleep(1100);
    const lateStop = await json('render_stop_recording', { pageId, recordingId: lateStart.recordingId });
    const lateTypes = lateStop.events.map((e) => e.type);
    assert.ok(lateTypes.includes('node_appeared'), `delayed element should trigger node_appeared: ${lateTypes.join(',')}`);
    assert.ok(lateTypes.includes('node_replaced'), `replacement should trigger node_replaced: ${lateTypes.join(',')}`);

    // maxDuration 自动冻结（小于 350ms 的短录制也保留尾段样本，时长不超过 maxDuration，且到时立即停止视觉帧）
    await json('evaluate_script', {
      pageId,
      waitForStableDom: false,
      function: `() => { window.__freezeMove = document.getElementById('moving-menu').animate([{ transform: 'translateX(0px)' }, { transform: 'translateX(120px)' }], { duration: 1500, iterations: Infinity, id: 'freeze-move' }); return true; }`,
    });
    const freezeStart = await json('render_start_recording', {
      pageId,
      targets: [{ selector: '#moving-menu' }],
      include: ['geometry', 'clipping', 'screenshots'],
      maxDuration: 120,
    });
    await sleep(550);
    const frozenFrame = await json('get_render_frame', {
      pageId,
      recordingId: freezeStart.recordingId,
      timeMs: 60,
    });
    assert.equal(frozenFrame.status, 'frozen', 'maxDuration should freeze without manual stop');
    assert.ok(frozenFrame.targets[0].actualTimeMs > 10, `短录制自动冻结应保留尾段样本（非只剩初始帧）：actual=${frozenFrame.targets[0].actualTimeMs}`);
    const frozenStop = await json('render_stop_recording', { pageId, recordingId: freezeStart.recordingId });
    assert.equal(frozenStop.stopReason, 'max_duration');
    assert.ok(frozenStop.durationMs <= 120.01, `冻结时长不应超过 maxDuration：${frozenStop.durationMs}`);
    assert.ok(frozenStop.screenshots.count < 30, `冻结后不应继续采集大量视觉帧：${frozenStop.screenshots.count}`);
    if (frozenStop.screenshots.indexFilePath) {
      const idx = JSON.parse(readFileSync(frozenStop.screenshots.indexFilePath, 'utf8'));
      assert.ok(idx.frames.every((f) => f.timeMs <= frozenStop.durationMs + 0.01), '视觉帧 timeMs 应全部在 [0, durationMs/maxDuration] 窗口内');
      visualIndexesToClean.push(frozenStop.screenshots.indexFilePath);
    }
    await json('evaluate_script', { pageId, waitForStableDom: false, function: `() => { window.__freezeMove?.cancel(); return true; }` });

    // 主线程同步卡顿超过 maxDuration：窗内尾段保留，超窗后才发生的 click 标记绝不混入 frames/markers/animationEvents
    const stallStart = await json('render_start_recording', {
      pageId,
      targets: [{ selector: '#moving-menu' }],
      include: ['geometry', 'visibility', 'clipping', 'animations'],
      maxDuration: 150,
    });
    assert.equal(stallStart.recording, true);
    await json('evaluate_script', {
      pageId,
      waitForStableDom: false,
      function: `() => {
        const end = performance.now() + 260;
        while (performance.now() < end) {}
        document.getElementById('moving-menu').click();
        return true;
      }`,
    });
    await sleep(250);
    const stallStop = await json('render_stop_recording', { pageId, recordingId: stallStart.recordingId });
    assert.ok(stallStop.durationMs <= 150.01, `卡顿超过 maxDuration 后 durationMs 仍须 <= maxDuration：${stallStop.durationMs}`);
    assert.ok(!stallStop.interactionMarkers.some((m) => m.type === 'click'), '窗口内未发生 click，超窗后的 click 不得进入 MCP interactionMarkers');
    assert.ok(stallStop.interactionMarkers.every((m) => m.tMs <= stallStop.durationMs + 0.001));
    const stallArchive = JSON.parse(zlib.gunzipSync(readFileSync(stallStop.samplesFilePath)).toString('utf8'));
    assert.ok(stallArchive.frames.length > 0, '卡顿窗口内的尾段样本仍应保留');
    assert.ok(stallArchive.frames.every((f) => f.tMs <= stallStop.durationMs + 0.001));
    assert.ok(stallArchive.markers.every((m) => m.tMs <= stallStop.durationMs + 0.001));
    assert.ok(stallArchive.animationEvents.every((a) => a.tMs <= stallStop.durationMs + 0.001));
    assert.ok(!stallArchive.markers.some((m) => m.type === 'click'), '全量归档 markers 也不含超窗 click');

    // 主文档导航立即中断采样并停止截图，不混入后续文档画面
    const navRec = await json('render_start_recording', {
      pageId,
      targets: [{ selector: '#moving-menu' }],
      include: ['geometry', 'clipping', 'screenshots'],
      maxDuration: 5000,
    });
    await sleep(250);
    await json('navigate_page', { pageId, type: 'reload' });
    await sleep(450);
    const navStop = await json('render_stop_recording', { pageId });
    assert.equal(navStop.interrupted, true);
    assert.equal(navStop.truncated, true);
    assert.ok(navStop.truncatedReasons.includes('navigation_interrupted'));
    if (navStop.screenshots.indexFilePath) {
      const idx = JSON.parse(readFileSync(navStop.screenshots.indexFilePath, 'utf8'));
      assert.ok(idx.frames.every((f) => f.timeMs <= navStop.durationMs + 80), '导航后不应继续保存后续文档的视觉帧');
      visualIndexesToClean.push(navStop.screenshots.indexFilePath);
    }
    // 导航 reload 后 DOM 已重新加载，后续直接基于重载后的新文档继续测试

    // ── 4. 原生 MP4 录屏 + 同时 render 录制 + 错误路径 ──
    const uaInfo = await json('evaluate_script', { pageId, function: '() => navigator.userAgent', waitForStableDom: false });
    const chromeMajor = Number(/Chrome\/(\d+)/.exec(String(uaInfo.result))?.[1] ?? '0');
    const mp4Path = join(tempDir, 'native-record.mp4');
    const rawVidStart = await ctx.rawCall('screencast_start', { pageId, filePath: mp4Path, fps: 15 });
    let nativeMp4Checked = false;
    if (rawVidStart.isError) {
      const payload = JSON.parse(ctx.textOf(rawVidStart));
      // 严格校验旧版版本与错误码（单场景运行同样执行），并确认未写出任何 MP4 文件
      const legacy = validateUnsupportedScreencast(chromeMajor, payload.code);
      assert.equal(existsSync(mp4Path), false, '不支持原生 MP4 时不应写出 MP4 文件');
      ctx.unsupportedScreencast = legacy;
      console.log(`native MP4 unsupported on Chrome ${chromeMajor}, verified ${legacy.code} and no file written`);
    } else {
      ctx.calledTools.add('screencast_start');
      const vidStart = JSON.parse(ctx.textOf(rawVidStart));
      assert.equal(vidStart.recording, true);
      // 同时开启 render 录制证明二者可并行
      const parallelRender = await json('render_start_recording', { pageId, targets: [{ selector: '#moving-menu' }], maxDuration: 3000 });
      await json('click', { pageId, selector: '#trigger-menu' });
      await sleep(800);
      await json('render_stop_recording', { pageId, recordingId: parallelRender.recordingId }).then((r) => { if (r.samplesFilePath) unlinkQuiet(r.samplesFilePath); });
      const vidStop = await json('screencast_stop', { pageId });
      assert.equal(vidStop.filePath, mp4Path);
      assert.equal(vidStop.mimeType, 'video/mp4');
      assert.ok(vidStop.bytes > 100 && statSync(mp4Path).size === vidStop.bytes);
      const mp4Buf = readFileSync(mp4Path);
      assert.equal(mp4Buf.subarray(4, 8).toString('ascii'), 'ftyp', 'MP4 file must start with ISO BMFF ftyp box');
      assert.equal(vidStop.audio, false);
      nativeMp4Checked = true;
    }
    assert.ok(nativeMp4Checked || ctx.unsupportedScreencast !== null);
    await expectError('screencast_stop', { pageId }, 'SCREENCAST_NOT_RECORDING');
    await expectError('screencast_start', { pageId, filePath: join(homedir(), 'syd-mp4-outside.mp4') }, 'PATH_NOT_ALLOWED');
    await expectError('screencast_start', { pageId, filePath: join(tempDir, 'bad-ext.txt') }, 'INVALID_ARGUMENT');

    // ── 5. 动画枚举与控制（CSS 无限动画 -> 无限时长不输出 Infinity） ──
    const docAnims = await json('list_animations', { pageId });
    assert.ok(docAnims.totalCount >= 1);
    const boxAnims = await json('list_animations', { pageId, selector: '#anim-target' });
    assert.ok(boxAnims.totalCount >= 1);
    const anim0 = boxAnims.animations[0];
    assert.equal(anim0.infiniteDuration || anim0.durationMs > 0, true);
    if (anim0.iterationsInfinite) assert.equal(anim0.iterations, null);
    assert.ok(Array.isArray(anim0.keyframes) && anim0.keyframes.length >= 2);
    assert.ok(anim0.keyframes[0].easing);
    assert.ok(anim0.keyframes.every((kf) => 'computedOffset' in kf));

    // offset 未指定的中间关键帧：offset 为 null 但 computedOffset 保留（约 0.5）
    await json('evaluate_script', {
      pageId,
      waitForStableDom: false,
      function: `() => { window.__kfAnims = [document.getElementById('waapi-box').animate([{ opacity: 1 }, { opacity: 0.4 }, { opacity: 1 }], { duration: 5000, iterations: 20 })]; window.__kfAnims[0].id = 'kf-offset-check'; return true; }`,
    });
    const kfList = await json('list_animations', { pageId, selector: '#waapi-box' });
    const kfAnim = kfList.animations.find((a) => a.id === 'kf-offset-check') ?? kfList.animations.find((a) => a.keyframes?.some((k) => k.offset === null));
    assert.ok(kfAnim, 'should find WAAPI animation with null offset keyframe');
    const nullOffsetKf = kfAnim.keyframes.find((k) => k.offset === null && typeof k.computedOffset === 'number' && k.computedOffset > 0.1 && k.computedOffset < 0.9);
    assert.ok(nullOffsetKf && typeof nullOffsetKf.computedOffset === 'number', `computedOffset should be present: ${JSON.stringify(kfAnim.keyframes)}`);
    assert.ok(Math.abs(nullOffsetKf.computedOffset - 0.5) < 0.01);

    // 真实 Chrome 动画生命周期：非 fill WAAPI finish 后 getAnimations 移除应记 animation_end 而非 cancel；真正 cancel 记 animation_cancel；去重
    const lifeStart = await json('render_start_recording', {
      pageId,
      targets: [{ selector: '#waapi-box' }],
      include: ['geometry', 'animations'],
      maxDuration: 5000,
    });
    const lifeRes = await json('evaluate_script', {
      pageId,
      waitForStableDom: false,
      format: 'script',
      function: `
        const box = document.getElementById('waapi-box');
        const a = box.animate([{ opacity: 0.7 }, { opacity: 1 }], { duration: 180, id: 'nonfill-waapi-1' });
        await a.finished;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const stateAfterFinish = a.playState;
        await new Promise((r) => setTimeout(r, 120));
        const b = box.animate([{ opacity: 0.5 }, { opacity: 1 }], { duration: 2000, id: 'cancelled-waapi-2' });
        await new Promise((r) => setTimeout(r, 80));
        b.cancel();
        await new Promise((r) => setTimeout(r, 120));
        return { stateAfterFinish, bState: b.playState };
      `,
    });
    assert.equal(lifeRes.result.stateAfterFinish, 'finished');
    const lifeStop = await json('render_stop_recording', { pageId, recordingId: lifeStart.recordingId });
    const evs = lifeStop.events;
    const nonfillEnd = evs.filter((e) => e.type === 'animation_end' && e.animation?.id === 'nonfill-waapi-1');
    const nonfillCancel = evs.filter((e) => e.type === 'animation_cancel' && e.animation?.id === 'nonfill-waapi-1');
    assert.equal(nonfillEnd.length, 1, `非 fill 动画应产生唯一 animation_end：${JSON.stringify(evs)}`);
    assert.equal(nonfillEnd[0].animation.playState, 'finished');
    assert.equal(nonfillCancel.length, 0, `非 fill 自然结束绝不能报 animation_cancel：${JSON.stringify(nonfillCancel)}`);
    const realCancel = evs.filter((e) => e.type === 'animation_cancel' && e.animation?.id === 'cancelled-waapi-2');
    assert.equal(realCancel.length, 1, '真实 cancel 应产生 animation_cancel');
    assert.equal(evs.filter((e) => e.type === 'animation_end' && e.animation?.id === 'cancelled-waapi-2').length, 0);

    // 同一 Animation 对象 finished 后 a.play() 重播须记 2 对 start/end；初始 paused 首次 play 记 1 次 start（pause/resume 不算新一轮）；
    // 录制前已 finished+fill 保持的旧动画只在 sample 出现，不伪造 end/cancel
    await json('evaluate_script', {
      pageId,
      waitForStableDom: false,
      format: 'script',
      function: `
        const box = document.getElementById('waapi-box');
        window.__preFillAnim = box.animate([{ opacity: 0.85 }, { opacity: 1 }], { duration: 30, fill: 'forwards', id: 'pre-finished-fill' });
        await window.__preFillAnim.finished;
        return window.__preFillAnim.playState;
      `,
    });
    const replayStart = await json('render_start_recording', {
      pageId,
      targets: [{ selector: '#waapi-box' }],
      include: ['geometry', 'animations'],
      maxDuration: 6000,
    });
    const replayRes = await json('evaluate_script', {
      pageId,
      waitForStableDom: false,
      format: 'script',
      function: `
        const box = document.getElementById('waapi-box');
        const a = box.animate([{ opacity: 0.7 }, { opacity: 1 }], { duration: 140, id: 'replay-waapi' });
        await a.finished;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const firstState = a.playState;
        a.play();
        await new Promise((r) => setTimeout(r, 40));
        const midReplayState = a.playState;
        await a.finished;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const secondState = a.playState;
        const p = box.animate([{ opacity: 0.6 }, { opacity: 0.8 }], { duration: 80, id: 'paused-start-waapi' });
        p.pause();
        await new Promise((r) => setTimeout(r, 60));
        const pausedBeforePlay = p.playState;
        p.play();
        await new Promise((r) => setTimeout(r, 20));
        // 普通 pause -> resume 不应再记一对新的 animation_start
        p.pause();
        await new Promise((r) => setTimeout(r, 30));
        p.play();
        await p.finished;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        await new Promise((r) => setTimeout(r, 60));
        return { firstState, midReplayState, secondState, pausedBeforePlay };
      `,
    });
    assert.equal(replayRes.result.firstState, 'finished');
    assert.equal(replayRes.result.midReplayState, 'running');
    assert.equal(replayRes.result.secondState, 'finished');
    assert.equal(replayRes.result.pausedBeforePlay, 'paused');
    const replayStop = await json('render_stop_recording', { pageId, recordingId: replayStart.recordingId });
    const replayArchive = JSON.parse(zlib.gunzipSync(readFileSync(replayStop.samplesFilePath)).toString('utf8'));
    const allAnimEvents = replayArchive.summary.events;
    const replayEvs = allAnimEvents.filter((e) => e.animation?.id === 'replay-waapi');
    assert.deepEqual(replayEvs.map((e) => e.type), ['animation_start', 'animation_end', 'animation_start', 'animation_end'],
      `同一对象重播必须恰好 2 对 start/end：${JSON.stringify(replayEvs)}`);
    assert.ok(replayEvs.every((e) => e.animation.playState === (e.type === 'animation_end' ? 'finished' : 'running')));
    const pausedEvs = allAnimEvents.filter((e) => e.animation?.id === 'paused-start-waapi');
    assert.deepEqual(pausedEvs.map((e) => e.type), ['animation_start', 'animation_end'],
      `初始 paused + 中途普通 pause/resume 不得拆成多轮 start：${JSON.stringify(pausedEvs)}`);
    const preFillEvs = allAnimEvents.filter((e) => e.animation?.id === 'pre-finished-fill');
    assert.deepEqual(preFillEvs, [], `录制前已 finished 且 fill 保持的旧动画不得伪造 start/end/cancel：${JSON.stringify(preFillEvs)}`);
    const initReplayFrame = await json('get_render_frame', { pageId, recordingId: replayStart.recordingId, timeMs: 0 });
    assert.ok(initReplayFrame.targets[0].sample.animations.some((an) => an.id === 'pre-finished-fill' && an.playState === 'finished'),
      '初始 finished+fill 动画应正常出现在初始 sample.animations 中');
    await json('evaluate_script', { pageId, waitForStableDom: false, function: `() => { window.__preFillAnim?.cancel(); window.__preFillAnim = null; return true; }` });

    // CSS transition 完成 vs 被打断（两次改值产生新 transition）：正常完成的有 animation_end，被打断的不伪造 end
    const cssTrStart = await json('render_start_recording', {
      pageId,
      targets: [{ selector: '#css-tr' }],
      include: ['geometry', 'animations'],
      maxDuration: 4000,
    });
    await json('evaluate_script', {
      pageId,
      waitForStableDom: false,
      format: 'script',
      function: `
        const el = document.getElementById('css-tr');
        el.style.width = '200px';
        await new Promise((r) => setTimeout(r, 100));
        el.style.width = '280px';
        await new Promise((r) => setTimeout(r, 900));
        return true;
      `,
    });
    const cssTrStop = await json('render_stop_recording', { pageId, recordingId: cssTrStart.recordingId });
    const cssTransEvents = cssTrStop.events.filter((e) => (e.type === 'animation_end' || e.type === 'animation_cancel') && e.animation?.transitionProperty === 'width');
    assert.ok(cssTransEvents.some((e) => e.type === 'animation_end'), `被改值打断后第二次 transition 正常完成应有 end：${JSON.stringify(cssTransEvents)}`);

    const paused = await json('control_animations', { pageId, selector: '#anim-target', action: 'pause' });
    assert.equal(paused.ok, true);
    assert.equal(paused.animations[0].playState, 'paused');

    const seeked = await json('control_animations', { pageId, selector: '#anim-target', action: 'seek', timeMs: 600 });
    assert.equal(seeked.ok, true);
    assert.equal(seeked.animations[0].playState, 'paused');
    assert.ok(Math.abs(seeked.animations[0].currentTimeMs - 600) < 5);
    await sleep(150);
    const afterSeekList = await json('list_animations', { pageId, selector: '#anim-target' });
    assert.ok(Math.abs(afterSeekList.animations[0].currentTimeMs - 600) < 5, 'seek 后应停在本地时间便于截图');

    const slowed = await json('control_animations', { pageId, selector: '#anim-target', action: 'setPlaybackRate', playbackRate: 0.25 });
    assert.equal(slowed.animations[0].playbackRate, 0.25);
    await json('control_animations', { pageId, selector: '#anim-target', action: 'setPlaybackRate', playbackRate: 1 });
    const resumed = await json('control_animations', { pageId, selector: '#anim-target', action: 'resume' });
    assert.equal(resumed.animations[0].playState, 'running');

    await expectError('control_animations', { pageId, action: 'pause' }, 'INVALID_TARGET');
    await expectError('control_animations', { pageId, selector: '#anim-target', action: 'seek' }, 'INVALID_ARGUMENT');
    // all:true 全页恢复播放与速率
    const allResumed = await json('control_animations', { pageId, all: true, action: 'setPlaybackRate', playbackRate: 1 });
    assert.equal(allResumed.ok, true);
    await json('control_animations', { pageId, all: true, action: 'resume' });

    // ── 6. CPU 节流设置与清空（跨刷新回放） ──
    const emuCpu = await json('emulate', { pageId, cpuThrottlingRate: 4 });
    assert.equal(emuCpu.overrides.cpuThrottlingRate, 4);
    assert.ok(emuCpu.changes.includes('cpuThrottlingRate'));
    const emuCpuReload = await json('emulate', { pageId, cpuThrottlingRate: 4 });
    assert.equal(emuCpuReload.overrides.cpuThrottlingRate, 4);
    const emuReset = await json('emulate', { pageId, cpuThrottlingRate: 1 });
    assert.equal(emuReset.overrides.cpuThrottlingRate, null);
    // cpuThrottlingRate < 1 在 strict Zod schema 阶段即拒绝（协议校验错误文本，非工具 handler JSON）
    const badCpu = await ctx.rawCall('emulate', { pageId, cpuThrottlingRate: 0.5 });
    assert.equal(badCpu.isError, true);
    assert.match(ctx.textOf(badCpu), /Input validation error|Invalid arguments/);

    // ── 7. 真实 trace：reload+ignoreCache、自定义扩展轨、insight 与错误路径、autoStop ──
    const tracePath = join(tempDir, 'trace-from-start.json.gz');
    const trStart = await json('performance_start_trace', { pageId, reload: true, ignoreCache: true, filePath: tracePath });
    assert.equal(trStart.recording, true);
    assert.equal(trStart.reload, true);
    await expectError('performance_start_trace', { pageId }, 'TRACE_ALREADY_RECORDING');

    const customRes = await json('evaluate_script', {
      pageId,
      waitForStableDom: false,
      format: 'script',
      function: `
        const base = performance.now();
        performance.measure('step-one', { start: base, duration: 35, detail: { devtools: { dataType: 'track-entry', track: 'syd-flow', trackGroup: 'flow-a' } } });
        performance.measure('step-two', { start: base + 80, duration: 25, detail: { devtools: { dataType: 'track-entry', track: 'syd-flow', trackGroup: 'flow-a' } } });
        performance.measure('step-other-group', { start: base + 40, duration: 20, detail: { devtools: { dataType: 'track-entry', track: 'syd-flow', trackGroup: 'flow-b' } } });
        // 制造一次长任务（>50ms）供摘要与 trace 分析使用
        const t0 = performance.now();
        let acc = 0;
        while (performance.now() - t0 < 70) { acc += Math.sqrt(acc + 1); }
        return { acc, done: true };
      `,
    });
    assert.equal(customRes.result.done, true);
    await sleep(500);

    // stop 不提供 filePath 时沿用 start 的 filePath，真 gzip .json.gz
    const trStop = await json('performance_stop_trace', { pageId });
    assert.equal(trStop.filePath, tracePath);
    assert.equal(trStop.compressed, true);
    assert.ok(existsSync(tracePath) && statSync(tracePath).size > 1000);
    const tbuf = readFileSync(tracePath);
    assert.equal(tbuf[0], 0x1f);
    assert.equal(tbuf[1], 0x8b);
    const parsedTrace = JSON.parse(zlib.gunzipSync(tbuf).toString('utf8'));
    assert.ok(Array.isArray(parsedTrace.traceEvents) && parsedTrace.traceEvents.length > 100);
    assert.equal(trStop.parseError, undefined);
    assert.ok(trStop.summary && trStop.summary.bounds.range > 0);
    assert.ok(trStop.summary.longTasks.count >= 1);

    const sets = trStop.summary.insightSets.filter((s) => s.insights.length > 0);
    assert.ok(sets.length > 0, 'real trace should contain insightSets with insights');
    const pickSet = sets[0];
    const pickInsight = pickSet.insights.find((i) => i.name === 'ForcedReflow') ?? pickSet.insights[0];
    const insightDetail = await json('performance_analyze_insight', {
      pageId,
      insightSetId: pickSet.id,
      insightName: pickInsight.name,
    });
    assert.equal(insightDetail.insightName, pickInsight.name);
    assert.ok(insightDetail.state && insightDetail.title);
    await expectError('performance_analyze_insight', { pageId, insightSetId: pickSet.id, insightName: 'DoesNotExistInsight' }, 'INSIGHT_NOT_FOUND');

    // custom track：歧义提示 -> trackGroup 消歧 -> min/max µs 过滤与分页与 byName 汇总
    const amb = await json('performance_analyze_custom_track', { pageId, trackName: 'syd-flow' });
    assert.equal(amb.total, 3);
    assert.equal(amb.ambiguous, true);
    assert.ok(amb.ambiguityHint);

    const groupA = await json('performance_analyze_custom_track', { pageId, trackName: 'syd-flow', trackGroup: 'flow-a' });
    assert.equal(groupA.ambiguous, false);
    assert.equal(groupA.total, 2);
    assert.equal(groupA.byName.length, 2);
    assert.ok(groupA.byName.every((b) => b.inclusiveDurationMs >= 24));
    assert.ok(groupA.matchedWallTimeMs > 0);
    const e0 = groupA.entries[0];
    assert.ok(e0.ts > 0 && e0.dur > 0);
    const filteredByMin = await json('performance_analyze_custom_track', {
      pageId, trackName: 'syd-flow', trackGroup: 'flow-a', min: e0.ts + 1000, pageIdx: 0, pageSize: 50,
    });
    assert.equal(filteredByMin.total, 1);
    assert.equal(filteredByMin.entries[0].name, 'step-two');
    const pageB = await json('performance_analyze_custom_track', {
      pageId, trackName: 'syd-flow', trackGroup: 'flow-a', pageIdx: 1, pageSize: 1,
    });
    assert.equal(pageB.total, 2);
    assert.equal(pageB.entries.length, 1);
    assert.equal(pageB.entries[0].name, 'step-two');

    // autoStop=true 等 5s 直接返回 stop 结果（写受管临时 .json.gz）
    const autoRes = await json('performance_start_trace', { pageId, autoStop: true });
    assert.equal(autoRes.recording, false);
    assert.equal(autoRes.autoStopped, true);
    assert.ok(String(autoRes.filePath).endsWith('.json.gz') && existsSync(autoRes.filePath));
    assert.ok(existsSync(autoRes.filePath) && (readFileSync(autoRes.filePath)[0] === 0x1f));
    unlinkQuiet(autoRes.filePath);
    unlinkQuiet(tracePath);

    console.log('fixture-render checks passed:', JSON.stringify({
      pageId,
      discreteClippingEvents: rightClips.length,
      occlusionEventsTotal: occStop.occlusionEventsTotal,
      occlusionPeakRatio: occMain.maxOccludedRatio,
      replayEvents: replayEvs.map((e) => e.type),
      stallDurationMs: stallStop.durationMs,
      screenshotCount: recStop.screenshots.count,
      nativeMp4Checked,
      insightName: insightDetail.insightName,
      customTrackTotal: amb.total,
    }));

    // 清理本场景 opt-in 视觉帧 JPEG 与索引临时文件（其余受管文件交由 ArtifactStore 24h 过期清理）
    for (const idxPath of visualIndexesToClean) {
      try {
        const idx = JSON.parse(readFileSync(idxPath, 'utf8'));
        for (const f of idx.frames ?? []) unlinkQuiet(f.filePath);
        unlinkQuiet(idxPath);
      } catch {
        // ignore
      }
    }
  },
};

function unlinkQuiet(p) {
  try {
    unlinkSync(p);
  } catch {
    // ignore
  }
}
