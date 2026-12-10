'use strict';

// Register the panel before any Photoshop operation or geometry initialization.
const { entrypoints } = require('uxp');
let panelNode = null;
let busy = false;
const DEFAULT_COLOR = "#F9F6ED";
let photoshopAPI = null;
let app, action, core, constants;

entrypoints.setup({
  panels: {
    cutoutPanel: {
      create(rootNode) { attachPanel(rootNode); },
      show(rootNode) { attachPanel(rootNode); }
    }
  }
});

window.addEventListener('message', async event => {
  if (!panelNode || event.source !== panelNode) return;
  const request = event.data;
  if (!request || typeof request !== 'object') return;
  if (request.type === 'ready') {
    post({type:'busy', busy});
    return;
  }
  if (busy || !['generate', 'pickColor'].includes(request.type)) return;
  busy = true;
  post({type:'busy', busy:true});
  try {
    if (request.type === 'generate') await run(request);
    else await chooseColor(request.color);
  } catch (err) {
    report(err.message || String(err), true);
    console.error('剪贴画硬边轮廓：', err);
  } finally {
    busy = false;
    post({type:'busy', busy:false});
  }
});

function attachPanel(rootNode) {
  const parent = rootNode && typeof rootNode.appendChild === 'function' ? rootNode : document.body;
  if (!panelNode) {
    panelNode = document.createElement('webview');
    panelNode.id = 'panel';
    panelNode.setAttribute('width', '100%');
    panelNode.setAttribute('height', '100%');
    panelNode.addEventListener('loaderror', event => {
      console.error('剪贴画硬边轮廓：面板加载失败', event.code, event.message);
    });
    panelNode.setAttribute('src', 'plugin:/panel.html');
  }
  if (panelNode.parentNode !== parent) parent.appendChild(panelNode);
}

function post(message) {
  if (panelNode) panelNode.postMessage(message);
}
function report(message, isError = false) {
  post({type:'status', message, isError});
}

function parseHex(value) {
  const match = String(value).trim().match(/^#?([0-9a-f]{6})$/i);
  if (!match) return null;
  const hex = match[1].toUpperCase();
  return {hex: '#' + hex, red: parseInt(hex.slice(0,2),16), grain: parseInt(hex.slice(2,4),16), blue: parseInt(hex.slice(4,6),16)};
}
function colorDescriptor(color) {
  return {_obj:'RGBColor', red:color.red, grain:color.grain, blue:color.blue};
}
function pickerHex(result) {
  if (!result || result.value === false) return null;
  const candidates = [result.RGBFloatColor, result.color];
  for (const c of candidates) {
    if (!c) continue;
    const values = [c.red, c.grain === undefined ? c.green : c.grain, c.blue];
    if (values.every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 255)) {
      return '#' + values.map(v => Math.round(v).toString(16).padStart(2,'0')).join('').toUpperCase();
    }
  }
  throw new Error('拾色器未返回可用的 RGB 颜色，请输入 HEX 色值。');
}
async function chooseColor(value) {
  try {
    const ps = require('photoshop');
    const start = parseHex(value) || parseHex(DEFAULT_COLOR);
    const result = await ps.core.executeAsModal(async () => {
      const values = await ps.action.batchPlay([{
        _obj:'showColorPicker', _target:[{_ref:'application'}],
        application:{_class:'null'}, value:true,
        color:colorDescriptor(start), dontRecord:true, forceNotify:true
      }], {});
      return values && values[0];
    }, {commandName:'选择底板颜色', interactive:true});
    if (result && result._obj === 'error') {
      if (result.result === -128) return;
      throw new Error(result.message || '无法打开拾色器。');
    }
    const hex = pickerHex(result);
    if (hex) {
      post({type:'color', hex});
      report('');
    }
  } catch (err) {
    if (err && (err.number === -128 || err.code === -128)) return;
    report('拾色器：' + (err.message || String(err)) + ' 可直接输入 HEX 色值。', true);
    console.warn('剪贴画硬边轮廓：拾色器', err);
  }
}

async function run(request) {
  const padding = Number(request.padding);
  const epsilon = Number(request.epsilon);
  const linkLayers = request.linkLayers === true;
  const color = parseHex(request.color);
  if (!Number.isInteger(padding) || padding < 1 || padding > 500 ||
      !Number.isFinite(epsilon) || epsilon < 1 || epsilon > 250) {
    report('向外扩展：1～500 的整数；轮廓简化：1～250。', true);
    return;
  }
  if (!color) {
    report('请输入有效的六位 HEX 色值，例如 #F9F6ED。', true);
    return;
  }
  post({type:'color', hex:color.hex});
  report('正在生成…');
  try {
    if (!photoshopAPI) photoshopAPI = require('photoshop');
    ({app, action, core, constants} = photoshopAPI);
    if (!app.activeDocument || app.activeDocument.activeLayers.length !== 1) {
      throw new Error('请打开文档，并选中一个已抠图图层。');
    }
    await core.executeAsModal(async (ctx) => {
      const suspension = await ctx.hostControl.suspendHistory({documentID: app.activeDocument.id, name: '生成剪贴画硬边轮廓'});
      try {
        await generateCutout(padding, epsilon, color, linkLayers);
      } catch (err) {
        await ctx.hostControl.resumeHistory(suspension, false);
        throw err;
      }
      await ctx.hostControl.resumeHistory(suspension, true);
    }, {commandName: '生成剪贴画硬边轮廓'});
    report(linkLayers ? '生成完成，已链接图层' : '生成完成');
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    report('生成失败：' + message, true);
    console.error('剪贴画硬边轮廓：', err && err.stack ? err.stack : err);
    try { if (app) await app.showAlert('生成失败：' + message); } catch (alertError) { console.warn(alertError); }
  }
}


const CutoutGeometry = (function () {
  'use strict';
  function xy(v) { return [Number(v[0]), Number(v[1])]; }
  function distance(a, b) {
    const x = a[0] - b[0], y = a[1] - b[1];
    return Math.sqrt(x*x + y*y);
  }
  function bezier(a, b, c, d, t) {
    const u = 1 - t;
    return [
      u*u*u*a[0] + 3*u*u*t*b[0] + 3*u*t*t*c[0] + t*t*t*d[0],
      u*u*u*a[1] + 3*u*u*t*b[1] + 3*u*t*t*c[1] + t*t*t*d[1]
    ];
  }
  function samplePath(sub, step) {
    const points = sub.pathPoints, result = [], count = points.length;
    for (let i = 0; i < count; i++) {
      const a = points[i], b = points[(i + 1) % count];
      const p0 = xy(a.anchor), p1 = xy(a.rightDirection);
      const p2 = xy(b.leftDirection), p3 = xy(b.anchor);
      const len = distance(p0, p1) + distance(p1, p2) + distance(p2, p3);
      const segments = Math.max(1, Math.min(160, Math.ceil(len / step)));
      for (let j = 0; j < segments; j++) result.push(bezier(p0, p1, p2, p3, j / segments));
    }
    return result;
  }
  function sqDistToSegment(p, a, b) {
    let dx = b[0] - a[0], dy = b[1] - a[1];
    const size = dx*dx + dy*dy;
    if (size === 0) return (p[0]-a[0])**2 + (p[1]-a[1])**2;
    const t = Math.max(0, Math.min(1, ((p[0]-a[0])*dx + (p[1]-a[1])*dy) / size));
    dx = p[0] - a[0] - t*dx;
    dy = p[1] - a[1] - t*dy;
    return dx*dx + dy*dy;
  }
  function rdp(points, epsilon) {
    if (points.length <= 2) return points.slice();
    const keep = new Array(points.length).fill(false), stack = [[0, points.length - 1]], limit = epsilon*epsilon;
    keep[0] = true; keep[points.length - 1] = true;
    while (stack.length) {
      const [start, stop] = stack.pop();
      let far = -1, best = limit;
      for (let i = start + 1; i < stop; i++) {
        const d = sqDistToSegment(points[i], points[start], points[stop]);
        if (d > best) { best = d; far = i; }
      }
      if (far >= 0) {
        keep[far] = true;
        stack.push([start, far], [far, stop]);
      }
    }
    return points.filter((_, i) => keep[i]);
  }
  function simplifyRing(points, epsilon) {
    if (points.length < 4) return points.slice();
    let far = 1, best = 0;
    for (let i = 1; i < points.length; i++) {
      const d = distance(points[i], points[0]);
      if (d > best) { best = d; far = i; }
    }
    const left = rdp(points.slice(0, far + 1), epsilon);
    const right = rdp(points.slice(far).concat([points[0]]), epsilon);
    left.pop(); right.pop();
    return left.concat(right);
  }
  function signedArea(poly) {
    let area = 0;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i+1) % poly.length];
      area += a[0]*b[1] - b[0]*a[1];
    }
    return area / 2;
  }
  function pointInPolygon(p, polygon) {
    let inside = false;
    for (let i = 0, j = polygon.length-1; i < polygon.length; j = i++) {
      const a = polygon[i], b = polygon[j];
      if ((a[1] > p[1]) !== (b[1] > p[1]) &&
          p[0] < (b[0]-a[0])*(p[1]-a[1])/(b[1]-a[1]) + a[0]) inside = !inside;
    }
    return inside;
  }
  const api = {samplePath, simplifyRing, signedArea, pointInPolygon};
  return api;
})();

function ensureSelection(doc, msg) {
  if (!doc.selection.bounds) throw new Error(msg);
}
function hasWorkPath(doc) {
  for (let i = 0; i < doc.pathItems.length; i++) {
    if (doc.pathItems[i].kind === constants.PathKind.WORKPATH) return true;
  }
  return false;
}
function uniqueChannelName(doc, tag) {
  const base = '__Cutout_' + tag + '_' + Date.now();
  let name = base, i = 1;
  const names = new Set();
  for (let j = 0; j < doc.channels.length; j++) names.add(doc.channels[j].name);
  while (names.has(name)) name = base + '_' + i++;
  return name;
}
async function saveSelection(doc, tag) {
  const name = uniqueChannelName(doc, tag);
  await doc.selection.save(name);
  return doc.channels.getByName(name);
}
async function checkedAction(command) {
  const results = await action.batchPlay([command], {});
  const first = results && results[0];
  if (first && String(first._obj).toLowerCase() === 'error') {
    throw new Error(first.message || 'Photoshop 操作失败');
  }
  return first;
}
async function selectLayerById(layerId) {
  await checkedAction({
    _obj: 'select',
    _target: [{_ref: 'layer', _id: layerId}],
    makeVisible: false,
    _options: {dialogOptions: 'silent'}
  });
}
async function loadMaskSelection(which) {
  const to = which === 'user' ?
    {_ref: 'channel', _enum: 'channel', _value: 'mask'} :
    {_ref: 'path', _enum: 'path', _value: 'vectorMask'};
  await checkedAction({
    _obj: 'set',
    _target: [{_ref: 'channel', _property: 'selection'}],
    to,
    _options: {dialogOptions: 'silent'}
  });
}
async function intersectWithMask(doc, which) {
  const saved = await saveSelection(doc, 'MaskSource');
  try {
    await loadMaskSelection(which);
    ensureSelection(doc, '无法读取图层蒙版的轮廓，请先手动载入选区。');
    await doc.selection.load(saved, constants.SelectionType.INTERSECT);
    ensureSelection(doc, '人物透明像素与图层蒙版没有有效交集。');
  } catch (e) {
    await doc.selection.load(saved, constants.SelectionType.REPLACE);
    throw new Error('自动读取' + (which === 'user' ? '图层蒙版' : '矢量蒙版') + '失败，请先手动载入人物选区。原始错误：' + e.message);
  } finally {
    await saved.remove();
  }
}
async function loadLayerOutline(doc, layer) {
  if (layer.isBackgroundLayer) throw new Error('请选择已抠好的人物图层，或先载入人物选区。');
  const result = await action.batchPlay([{
    _obj: 'get', _target: [{_ref: 'layer', _id: layer.id}]
  }], {});
  const info = result[0];
  if (info && String(info._obj).toLowerCase() === 'error') {
    throw new Error(info.message || '无法读取图层信息');
  }
  const userMask = !!info.hasUserMask && info.userMaskEnabled !== false;
  const vectorMask = !!info.hasVectorMask && info.vectorMaskEnabled !== false;
  await doc.selection.load(layer, constants.SelectionType.REPLACE);
  ensureSelection(doc, '当前图层透明区域没有有效人物轮廓，请先手动载入人物选区。');
  if (userMask) await intersectWithMask(doc, 'user');
  if (vectorMask) await intersectWithMask(doc, 'vector');
}
function readContours(workPath, epsilon) {
  const contours = [];
  for (let i = 0; i < workPath.subPathItems.length; i++) {
    const sub = workPath.subPathItems[i];
    if (!sub.closed || sub.pathPoints.length < 2) continue;
    const raw = CutoutGeometry.samplePath(sub, Math.max(1, Math.min(3, epsilon / 3)));
    if (raw.some(p => !Number.isFinite(p[0]) || !Number.isFinite(p[1]))) {
      throw new Error('轮廓坐标无效。');
    }
    if (raw.length < 3 || Math.abs(CutoutGeometry.signedArea(raw)) < 1) continue;
    contours.push({raw, depth: 0});
  }
  if (!contours.length) throw new Error('人物选区未能生成有效的闭合轮廓。');
  for (let i = 0; i < contours.length; i++) {
    for (let j = 0; j < contours.length; j++) {
      if (i !== j && CutoutGeometry.pointInPolygon(contours[i].raw[0], contours[j].raw)) contours[i].depth++;
    }
  }
  return contours.sort((a, b) => a.depth - b.depth);
}
function polygonsAtTolerance(contours, epsilon) {
  return contours.map(c => {
    const reduced = CutoutGeometry.simplifyRing(c.raw, epsilon);
    const shape = reduced.length >= 3 && Math.abs(CutoutGeometry.signedArea(reduced)) >= 1 ? reduced : c.raw;
    return {shape, depth: c.depth};
  });
}
function nearEdge(p, ring, tolerance) {
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i+1)%ring.length];
    const dx = b[0]-a[0], dy = b[1]-a[1], len = dx*dx+dy*dy;
    const t = len ? Math.max(0, Math.min(1, ((p[0]-a[0])*dx+(p[1]-a[1])*dy)/len)) : 0;
    if ((p[0]-a[0]-t*dx)**2+(p[1]-a[1]-t*dy)**2 <= tolerance*tolerance) return true;
  }
  return false;
}
function coversBoundary(candidate, reference) {
  return reference.every(c => c.raw.every(p => {
    let inside = false;
    for (const q of candidate) {
      if (nearEdge(p, q.shape, 1)) return true;
      if (CutoutGeometry.pointInPolygon(p, q.shape)) inside = q.depth % 2 === 0;
    }
    return inside;
  }));
}
function choosePolygons(contours, reference, epsilon) {
  let tolerance = epsilon;
  for (let i = 0; i < 12; i++) {
    const result = polygonsAtTolerance(contours, tolerance);
    if (coversBoundary(result, reference)) return result;
    tolerance /= 2;
  }
  throw new Error('简化后的矢量轮廓无法覆盖原始外扩边界，请调整参数。');
}
function makeSubPaths(polygons) {
  return polygons.map(c => {
    const sub = new app.SubPathInfo();
    sub.closed = true;
    sub.operation = c.depth % 2 ? constants.ShapeOperation.SHAPESUBTRACT : constants.ShapeOperation.SHAPEADD;
    sub.entireSubPath = c.shape.map(xy => {
      const point = new app.PathPointInfo();
      point.kind = constants.PointKind.CORNERPOINT;
      point.anchor = xy.slice();
      point.leftDirection = xy.slice();
      point.rightDirection = xy.slice();
      return point;
    });
    return sub;
  });
}
async function getLayerInfo(id) {
  return await checkedAction({_obj:'get', _target:[{_ref:'layer', _id:id}]});
}
async function createPaperLayer(doc, subjectLayer, color) {
  await selectLayerById(subjectLayer.id);
  await checkedAction({
    _obj:'make',
    _target:[{_ref:'contentLayer'}],
    using:{_obj:'contentLayer', name:'剪贴画底板', type:{_obj:'solidColorLayer', color:colorDescriptor(color)}},
    _options:{dialogOptions:'dontDisplay'}
  });
  const output = doc.activeLayers[0];
  if (!output || output.id === subjectLayer.id) throw new Error('未创建独立纯色图层。');
  await selectLayerById(output.id);
  let info = await getLayerInfo(output.id);
  if (info.hasUserMask) {
    await checkedAction({_obj:'delete', _target:[{_ref:'channel', _enum:'channel', _value:'mask'},{_ref:'layer', _id:output.id}], apply:false, _options:{dialogOptions:'dontDisplay'}});
  }
  if (info.hasVectorMask) {
    await checkedAction({_obj:'delete', _target:[{_ref:'path', _enum:'path', _value:'vectorMask'},{_ref:'layer', _id:output.id}], _options:{dialogOptions:'dontDisplay'}});
  }
  if (info.hasUserMask || info.hasVectorMask) await selectLayerById(output.id);
  return output;
}
async function linkOutputToSubject(output, subjectLayer) {
  await output.link(subjectLayer);
  const linked = output.linkedLayers;
  if (!linked || !Array.from(linked).some(layer => layer.id === subjectLayer.id)) {
    throw new Error('未能确认底板与原图层的链接关系。');
  }
}
async function generateCutout(padding, epsilon, color, linkLayers) {
  const doc = app.activeDocument;
  const subjectLayer = doc.activeLayers[0];
  const hadSelection = !!doc.selection.bounds;
  let stage = '检查人物选区';
  try {
    if (hasWorkPath(doc)) throw new Error('请先在路径面板中保存现有的未命名工作路径。');
    if (!hadSelection) await loadLayerOutline(doc, subjectLayer);
    ensureSelection(doc, '人物选区为空，请先载入抠图轮廓。');
    const sourceChannel = await saveSelection(doc, 'Source');
    stage = '外扩选区';
    await doc.selection.expand(padding);
    let workPath = await doc.selection.makeWorkPath(0.5);
    if (!workPath) throw new Error('无法读取外扩轮廓。');
    const reference = readContours(workPath, epsilon);
    await workPath.remove();
    await doc.selection.load(sourceChannel, constants.SelectionType.REPLACE);
    await doc.selection.expand(padding);
    // Leave room for straight segments while keeping the requested contour tolerance.
    await doc.selection.expand(Math.ceil(epsilon * 0.7) + 2);
    stage = '简化轮廓';
    workPath = await doc.selection.makeWorkPath(0.5);
    if (!workPath) throw new Error('无法读取待简化轮廓。');
    const polygons = choosePolygons(readContours(workPath, epsilon), reference, epsilon);
    await workPath.remove();
    await doc.selection.deselect();
    stage = '创建纯色图层';
    const output = await createPaperLayer(doc, subjectLayer, color);
    const pathName = '__Cutout_Vector_' + Date.now();
    stage = '构建多边形顶点';
    const subPaths = makeSubPaths(polygons);
    if (!subPaths.length) throw new Error('多边形没有闭合子路径。');
    console.log('剪贴画硬边轮廓：1.0.14 轮廓数=' + subPaths.length + '，顶点数=' + polygons.reduce((sum, c) => sum + c.shape.length, 0));
    stage = '写入多边形路径';
    await doc.pathItems.add(pathName, subPaths);
    stage = '读取已创建的多边形路径';
    const polygon = await doc.pathItems.getByName(pathName);
    if (!polygon) throw new Error('路径集合中找不到新建路径：' + pathName);
    const items = polygon.subPathItems;
    if (!items || typeof items.length !== 'number' || items.length === 0) {
      throw new Error('新建路径没有可读取的子路径：' + pathName);
    }
    if (items.length !== polygons.length) throw new Error('路径子轮廓数量与计算结果不一致：' + items.length + '/' + polygons.length);
    console.log('剪贴画硬边轮廓：路径读取成功，子路径数=' + items.length);
    stage = '激活形状图层及多边形路径';
    await selectLayerById(output.id);
    await polygon.select();
    stage = '建立矢量蒙版';
    if (!doc.activeLayers[0] || doc.activeLayers[0].id !== output.id) throw new Error('目标图层已改变。');
    await checkedAction({
      _obj:'make', _target:[{_ref:'path'}, {_ref:'layer', _id:output.id}],
      at:{_ref:'path', _enum:'path', _value:'vectorMask'},
      using:{_ref:'path', _enum:'ordinal', _value:'targetEnum'},
      _options:{dialogOptions:'dontDisplay'}
    });
    stage = '检查形状图层';
    const info = await getLayerInfo(output.id);
    if (!info.hasVectorMask || info.hasUserMask) throw new Error('矢量蒙版未正确绑定。');
    const mask = await checkedAction({_obj:'get', _target:[{_ref:'path',_enum:'path',_value:'vectorMask'},{_ref:'layer',_id:output.id}]});
    if (!mask.pathContents || !mask.pathContents.pathComponents || !mask.pathContents.pathComponents.length) throw new Error('矢量蒙版没有路径数据。');
    const bounds = output.boundsNoEffects;
    if (!bounds || !(Math.min(bounds.right,doc.width)>Math.max(bounds.left,0) && Math.min(bounds.bottom,doc.height)>Math.max(bounds.top,0))) throw new Error('形状没有与画布重叠。');
    stage = '清理临时路径并放置底板';
    const temporaryPath = await doc.pathItems.getByName(pathName);
    if (!temporaryPath) throw new Error('无法定位临时路径。');
    await temporaryPath.remove();
    await output.move(subjectLayer, constants.ElementPlacement.PLACEAFTER);
    stage = '恢复选区';
    if (hadSelection) await doc.selection.load(sourceChannel, constants.SelectionType.REPLACE);
    else await doc.selection.deselect();
    await sourceChannel.remove();
    if (linkLayers) {
      stage = '链接底板与原图层';
      await linkOutputToSubject(output, subjectLayer);
    }
    stage = '激活底板图层';
    await selectLayerById(output.id);
    console.log('剪贴画硬边轮廓：1.0.14 生成形状图层成功，ID=' + output.id + '，轮廓数=' + polygons.length);
  } catch (err) {
    console.error('剪贴画硬边轮廓：' + stage, err && err.stack ? err.stack : err);
    throw new Error(stage + '：' + (err && err.message ? err.message : String(err)));
  }
}
