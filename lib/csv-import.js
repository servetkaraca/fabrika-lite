const MAX_ROWS = 5000;
const MAX_CSV_LENGTH = 900_000;
const { isWithinIdealRuntimeTolerance } = require('./production-rules');

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}
function clean(value, max = 250) { return String(value ?? '').trim().slice(0, max); }
function normalizeName(value) {
  return String(value ?? '').trim().toLocaleLowerCase('tr-TR').replace(/ı/g, 'i')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}
function normalizeHeader(value) { return normalizeName(value).replace(/[\s_]+/g, ''); }
function parseCsvMatrix(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  const firstLine = source.split(/\r?\n/, 1)[0] || '';
  const semicolons = (firstLine.match(/;/g) || []).length;
  const commas = (firstLine.match(/,/g) || []).length;
  const separator = semicolons >= commas ? ';' : ',';
  const rows = [];
  let row = [], cell = '', quoted = false, quoteClosed = false;
  const pushCell = () => { row.push(cell); cell = ''; quoteClosed = false; };
  const pushRow = () => { pushCell(); rows.push(row); row = []; };
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') { cell += '"'; i++; }
        else { quoted = false; quoteClosed = true; }
      } else cell += char;
    } else if (quoteClosed) {
      if (char === separator) pushCell();
      else if (char === '\n' || char === '\r') {
        if (char === '\r' && source[i + 1] === '\n') i++;
        pushRow();
      } else if (char !== ' ' && char !== '\t') throw httpError(400, 'CSV alanında kapanış tırnağından sonra beklenmeyen karakter var.');
    } else if (char === '"') {
      if (cell.trim()) throw httpError(400, 'CSV alanında tırnak doğru konumda değil.');
      cell = ''; quoted = true;
    } else if (char === separator) pushCell();
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[i + 1] === '\n') i++;
      pushRow();
    } else cell += char;
  }
  if (quoted) throw httpError(400, 'CSV dosyasında kapanmamış tırnaklı alan var.');
  if (cell.length || row.length || quoteClosed) { row.push(cell); rows.push(row); }
  return rows.filter(items => items.some(value => String(value).trim()));
}
function parseNumber(value) {
  let number = String(value ?? '').trim().replace(/\u00a0/g, '').replace(/\s/g, '');
  if (!number) return NaN;
  const commas = (number.match(/,/g) || []).length;
  const dots = (number.match(/\./g) || []).length;
  if (commas && dots) {
    if (number.lastIndexOf(',') > number.lastIndexOf('.')) number = number.replace(/\./g, '').replace(',', '.');
    else number = number.replace(/,/g, '');
  } else if (commas > 1) number = number.replace(/,/g, '');
  else if (dots > 1) {
    const last = number.lastIndexOf('.');
    number = number.slice(0, last).replace(/\./g, '') + number.slice(last);
  } else if (commas === 1) number = number.replace(',', '.');
  return Number(number);
}
function parseDate(value) {
  const text = String(value ?? '').trim();
  let match = text.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})$/);
  let date = '';
  if (match) date = `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`;
  else {
    match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (match) date = match[0];
  }
  const parsed = new Date(`${date}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : '';
}
function columnsFor(headers) {
  const headersNormalized = headers.map(normalizeHeader);
  const col = (...aliases) => {
    const normalized = aliases.map(normalizeHeader);
    return headersNormalized.findIndex(header => normalized.includes(header));
  };
  return {
    date: col('tarih', 'date', 'workdate'),
    machineCode: col('makine kodu', 'machine code', 'machinecode', 'machinecode'),
    machine: col('makine', 'makine adı', 'makine adi', 'machine', 'machine name', 'machinename'),
    line: col('hat', 'bölüm', 'bolum', 'department', 'line'),
    shift: col('vardiya', 'shift', 'shift name', 'shiftname'),
    shiftCapacity: col('vardiya kapasitesi dk', 'vardiya planlı dk', 'vardiya planli dk', 'shift planned minutes', 'shift capacity minutes', 'capacity minutes'),
    productCode: col('ürün kodu', 'urun kodu', 'product code', 'productcode'),
    productName: col('ürün adı', 'urun adi', 'product name', 'productname'),
    product: col('ürün', 'urun', 'product'),
    unit: col('birim', 'unit'),
    ideal: col('ideal sn/birim', 'ideal sn/adet', 'ideal cycle sec', 'ideal seconds', 'ideal sn'),
    defaultIdeal: col('ürün varsayılan sn/birim', 'urun varsayilan sn/birim', 'ürün varsayılan sn/adet', 'urun varsayilan sn/adet', 'default ideal cycle sec', 'default ideal seconds'),
    pairIdeal: col('makineye özel sn/birim', 'makineye ozel sn/birim', 'makineye özel sn/adet', 'makineye ozel sn/adet', 'machine specific sec', 'machine ideal sec'),
    planned: col('planlı dk', 'planli dk', 'planned minutes', 'plannedmin'),
    down: col('duruş dk', 'durus dk', 'downtime minutes', 'downtime'),
    downtimeDetails: col('duruş detayları json', 'durus detaylari json', 'downtime details json'),
    downtimeNames: col('duruş nedenleri', 'durus nedenleri', 'duruş nedeni', 'durus nedeni', 'baskın', 'baskin', 'downtime reasons'),
    total: col('toplam adet', 'toplam', 'total', 'total units', 'totalunits'),
    scrap: col('hatalı adet', 'hatali adet', 'hatalı', 'hatali', 'fire', 'scrap', 'scrap units', 'scrapunits'),
    note: col('not', 'note'),
  };
}
function cell(row, index) { return index >= 0 ? String(row[index] ?? '').trim() : ''; }
function optionalNumber(row, index, label) {
  if (index < 0 || cell(row, index) === '') return null;
  const value = parseNumber(cell(row, index));
  if (!Number.isFinite(value)) throw httpError(400, `${label} sayısal değil.`);
  return value;
}
function parseRow(row, columns, rowNumber, ctx, dateInZone) {
  const workDate = parseDate(cell(row, columns.date));
  const machineName = clean(cell(row, columns.machine), 150);
  const shiftName = clean(cell(row, columns.shift), 100);
  const productCode = clean(cell(row, columns.productCode), 30);
  const productName = clean(cell(row, columns.productName), 150);
  const productAny = clean(cell(row, columns.product), 150);
  const plannedMinutes = columns.planned < 0 ? NaN : parseNumber(cell(row, columns.planned));
  const totalUnits = columns.total < 0 ? NaN : parseNumber(cell(row, columns.total));
  const rawScrap = cell(row, columns.scrap);
  const scrapUnits = columns.scrap < 0 || rawScrap === '' ? 0 : parseNumber(rawScrap);
  if (!workDate || workDate > dateInZone(ctx.timezone)) throw httpError(400, 'Tarih geçersiz veya gelecekte.');
  if (!machineName || !shiftName || (!productCode && !productName && !productAny)) throw httpError(400, 'Makine, vardiya ve ürün bilgileri gerekli.');
  if (!Number.isFinite(plannedMinutes) || plannedMinutes <= 0 || plannedMinutes > 1440) throw httpError(400, 'Planlı süre 0–1440 dakika arasında olmalı.');
  if (!Number.isSafeInteger(totalUnits) || totalUnits < 0 || !Number.isSafeInteger(scrapUnits) || scrapUnits < 0 || scrapUnits > totalUnits) {
    throw httpError(400, 'Toplam ve fire adetleri geçerli tam sayılar olmalı.');
  }
  const shiftCapacityMinutes = optionalNumber(row, columns.shiftCapacity, 'Vardiya kapasitesi');
  if (shiftCapacityMinutes !== null && (shiftCapacityMinutes <= 0 || shiftCapacityMinutes > 1440)) throw httpError(400, 'Vardiya kapasitesi 0–1440 dakika arasında olmalı.');
  const downMinutes = optionalNumber(row, columns.down, 'Duruş süresi');
  if (downMinutes !== null && downMinutes < 0) throw httpError(400, 'Duruş süresi negatif olamaz.');
  const idealCycleSec = optionalNumber(row, columns.ideal, 'İdeal çevrim');
  const defaultIdealCycleSec = optionalNumber(row, columns.defaultIdeal, 'Ürün varsayılan ideal süresi');
  const pairIdealCycleSec = optionalNumber(row, columns.pairIdeal, 'Makineye özel ideal süre');
  for (const [label, value] of [['İdeal çevrim', idealCycleSec], ['Ürün varsayılan ideal süresi', defaultIdealCycleSec], ['Makineye özel ideal süre', pairIdealCycleSec]]) {
    if (value !== null && (value <= 0 || value > 86400)) throw httpError(400, `${label} 0–86400 saniye arasında olmalı.`);
  }
  return {
    rowNumber, workDate, machineCode: clean(cell(row, columns.machineCode), 30), machineName,
    lineName: clean(cell(row, columns.line), 100), shiftName, shiftCapacityMinutes, productCode, productName,
    productAny, unit: clean(cell(row, columns.unit), 20), idealCycleSec, defaultIdealCycleSec, pairIdealCycleSec,
    plannedMinutes, downMinutes, totalUnits, scrapUnits, downtimeDetails: cell(row, columns.downtimeDetails),
    downtimeNames: clean(cell(row, columns.downtimeNames), 1000), note: clean(cell(row, columns.note), 1000),
  };
}
function importedCode(raw, prefix, label, rowNumber) {
  let code = String(raw || '').trim().toLocaleUpperCase('tr-TR').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 30);
  if (code.length < 2) {
    let slug = String(label || '').trim().toLocaleUpperCase('tr-TR').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^A-Z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 20);
    if (slug.length < 2) slug = String(rowNumber).padStart(2, '0');
    code = `${prefix}-${slug}`.slice(0, 30);
  }
  return code;
}
function uniqueMachineCode(db, ctx, raw, name, rowNumber) {
  const base = importedCode(raw, 'IMP-M', name, rowNumber);
  let code = base, suffix = 2;
  while (db.prepare('SELECT 1 FROM machines WHERE site_id=? AND code=? COLLATE NOCASE').get(ctx.siteId, code)) {
    const end = `-${suffix++}`;
    code = `${base.slice(0, 30 - end.length)}${end}`;
  }
  return code;
}
function uniqueProductCode(db, ctx, raw, name, rowNumber) {
  const base = importedCode(raw, 'IMP-P', name, rowNumber);
  let code = base, suffix = 2;
  while (db.prepare('SELECT 1 FROM products WHERE organization_id=? AND code=? COLLATE NOCASE').get(ctx.organizationId, code)) {
    const end = `-${suffix++}`;
    code = `${base.slice(0, 30 - end.length)}${end}`;
  }
  return code;
}
function matchingName(rows, name, label, predicate = () => true) {
  const key = normalizeName(name);
  const matches = rows.filter(row => predicate(row) && normalizeName(row.name) === key);
  if (matches.length > 1) throw httpError(400, `${label} adı birden fazla tanımla eşleşiyor; CSV’ye kod sütunu ekleyin.`);
  return matches[0] || null;
}
function resolveMachine(db, ctx, row, deps, created) {
  const all = db.prepare('SELECT id,code,name,line_name AS lineName,active FROM machines WHERE site_id=?').all(ctx.siteId);
  const code = row.machineCode ? importedCode(row.machineCode, 'IMP-M', row.machineName, row.rowNumber) : '';
  let machine = code ? all.find(item => normalizeName(item.code) === normalizeName(code)) : null;
  if (!machine) {
    const sameName = all.filter(item => normalizeName(item.name) === normalizeName(row.machineName));
    const sameLine = row.lineName ? sameName.filter(item => normalizeName(item.lineName) === normalizeName(row.lineName)) : sameName;
    if (sameLine.length > 1 || (!sameLine.length && sameName.length > 1)) {
      throw httpError(400, 'Makine adı birden fazla tanımla eşleşiyor; CSV’ye makine kodu ekleyin.');
    }
    machine = sameLine[0] || sameName[0] || null;
    if (code && machine && normalizeName(machine.code) !== normalizeName(code)) {
      throw httpError(409, `CSV’deki makine kodu ${code}, “${machine.name}” makinesinin ${machine.code} koduyla uyuşmuyor.`);
    }
  }
  if (machine) {
    if (!machine.active) throw httpError(400, `“${machine.name}” makinesi pasif; içe aktarmadan önce yeniden etkinleştirin.`);
    if (row.lineName && !machine.lineName) {
      db.prepare('UPDATE machines SET line_name=? WHERE id=? AND site_id=?').run(row.lineName, machine.id, ctx.siteId);
      deps.audit(ctx, 'machine', machine.id, 'update', { code: machine.code, name: machine.name, lineName: '' }, { code: machine.code, name: machine.name, lineName: row.lineName });
    }
    return machine;
  }
  if (row.machineName.length < 2) throw httpError(400, 'Yeni makine adı en az 2 karakter olmalı.');
  const machineId = deps.id();
  const machineCode = uniqueMachineCode(db, ctx, row.machineCode, row.machineName, row.rowNumber);
  db.prepare('INSERT INTO machines(id,site_id,code,name,line_name,active) VALUES(?,?,?,?,?,1)')
    .run(machineId, ctx.siteId, machineCode, row.machineName, row.lineName);
  deps.audit(ctx, 'machine', machineId, 'import', null, { code: machineCode, name: row.machineName, lineName: row.lineName });
  created.machines++;
  return { id: machineId, code: machineCode, name: row.machineName, lineName: row.lineName, active: 1 };
}
function resolveProduct(db, ctx, row, deps, created) {
  const all = db.prepare(`SELECT id,code,name,unit,default_ideal_cycle_sec AS defaultIdealCycleSec,active
    FROM products WHERE organization_id=?`).all(ctx.organizationId);
  const rawCode = row.productCode ? importedCode(row.productCode, 'IMP-P', row.productName || row.productAny, row.rowNumber) : '';
  const name = row.productName || row.productAny || rawCode;
  let product = rawCode ? all.find(item => normalizeName(item.code) === normalizeName(rawCode)) : null;
  if (!product && name) {
    const byName = matchingName(all, name, 'Ürün');
    if (rawCode && byName && normalizeName(byName.code) !== normalizeName(rawCode)) {
      throw httpError(409, `CSV’deki ürün kodu ${rawCode}, “${byName.name}” ürününün ${byName.code} koduyla uyuşmuyor.`);
    }
    product = byName;
  }
  const requestedUnit = row.unit || 'adet';
  const defaultIdeal = row.defaultIdealCycleSec || row.idealCycleSec || row.pairIdealCycleSec;
  if (product) {
    if (!product.active) throw httpError(400, `“${product.name}” ürünü pasif; içe aktarmadan önce yeniden etkinleştirin.`);
    if (row.unit && normalizeName(product.unit) !== normalizeName(requestedUnit)) throw httpError(409, `“${product.code}” ürününün birimi farklı; geçmiş kayıtları korumak için birim değiştirilmedi.`);
    if (!(Number(product.defaultIdealCycleSec) > 0) && Number(defaultIdeal) > 0) {
      db.prepare('UPDATE products SET default_ideal_cycle_sec=? WHERE id=? AND organization_id=?').run(defaultIdeal, product.id, ctx.organizationId);
      deps.audit(ctx, 'product', product.id, 'update', { code: product.code, name: product.name, defaultIdealCycleSec: product.defaultIdealCycleSec },
        { code: product.code, name: product.name, defaultIdealCycleSec: defaultIdeal });
      product.defaultIdealCycleSec = defaultIdeal;
    }
    return product;
  }
  if (!name || name.length < 2) throw httpError(400, 'Yeni ürün adı en az 2 karakter olmalı.');
  if (!Number.isFinite(Number(defaultIdeal)) || Number(defaultIdeal) <= 0 || Number(defaultIdeal) > 86400) {
    throw httpError(400, 'Yeni ürün için varsayılan veya kayıtlı ideal çevrim süresi gerekli.');
  }
  const productId = deps.id();
  const productCode = uniqueProductCode(db, ctx, row.productCode, row.productName || row.productAny || name, row.rowNumber);
  db.prepare(`INSERT INTO products(id,organization_id,code,name,unit,default_ideal_cycle_sec,active) VALUES(?,?,?,?,?,?,1)`)
    .run(productId, ctx.organizationId, productCode, name, requestedUnit, Number(defaultIdeal));
  deps.audit(ctx, 'product', productId, 'import', null, { code: productCode, name, unit: requestedUnit, defaultIdealCycleSec: Number(defaultIdeal) });
  created.products++;
  return { id: productId, code: productCode, name, unit: requestedUnit, defaultIdealCycleSec: Number(defaultIdeal), active: 1 };
}
function resolveShift(db, ctx, row, deps, created) {
  const all = db.prepare(`SELECT id,name,planned_minutes AS plannedMinutes,start_time AS startTime,end_time AS endTime,
      crosses_midnight AS crossesMidnight,active FROM shifts WHERE site_id=?`).all(ctx.siteId);
  const shift = matchingName(all, row.shiftName, 'Vardiya');
  if (shift) {
    if (!shift.active) throw httpError(400, `“${shift.name}” vardiyası pasif; içe aktarmadan önce yeniden etkinleştirin.`);
    return shift;
  }
  const plannedMinutes = row.shiftCapacityMinutes || row.plannedMinutes;
  if (!Number.isFinite(plannedMinutes) || plannedMinutes <= 0 || plannedMinutes > 1440) throw httpError(400, 'Yeni vardiyanın kapasitesi geçersiz.');
  const shiftId = deps.id();
  db.prepare(`INSERT INTO shifts(id,site_id,name,planned_minutes,start_time,end_time,crosses_midnight,active) VALUES(?,?,?,?,NULL,NULL,0,1)`)
    .run(shiftId, ctx.siteId, row.shiftName, plannedMinutes);
  deps.audit(ctx, 'shift', shiftId, 'import', null, { name: row.shiftName, plannedMinutes });
  created.shifts++;
  return { id: shiftId, name: row.shiftName, plannedMinutes, startTime: null, endTime: null, crossesMidnight: 0, active: 1 };
}
function parseDowntime(row) {
  const events = [];
  if (row.downtimeDetails) {
    let list;
    try { list = JSON.parse(row.downtimeDetails); } catch (_) { throw httpError(400, 'Duruş detayları JSON biçimi geçersiz.'); }
    if (!Array.isArray(list)) throw httpError(400, 'Duruş detayları JSON bir dizi olmalı.');
    if (list.length > 50) throw httpError(400, 'Bir üretim bölümü için en fazla 50 duruş detayı içe aktarılabilir.');
    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw httpError(400, 'Duruş detayı geçersiz.');
      const minutes = parseNumber(item.minutes ?? item.min);
      const reasonName = clean(item.reasonName ?? item.reason ?? item.name, 100);
      const reasonId = clean(item.reasonId, 100);
      const note = clean(item.note, 500);
      if (!Number.isFinite(minutes) || minutes < 0) throw httpError(400, 'Duruş dakikası geçersiz.');
      if (minutes > 0) events.push({ reasonId, reasonName, minutes, note });
    }
  } else if (row.downtimeNames) {
    const pieces = row.downtimeNames.split('|').map(value => value.trim()).filter(Boolean);
    for (const piece of pieces) {
      const match = piece.match(/^(.*?)\s+([+-]?(?:\d+(?:[.,]\d+)?))\s*dk$/i);
      if (match) {
        const minutes = parseNumber(match[2]);
        if (!Number.isFinite(minutes) || minutes < 0) throw httpError(400, 'Duruş dakikası geçersiz.');
        if (minutes > 0) events.push({ reasonId: '', reasonName: clean(match[1], 100), minutes, note: '' });
      }
    }
    if (!events.length && row.downMinutes > 0) events.push({ reasonId: '', reasonName: clean(row.downtimeNames, 100) || 'İçe aktarılan / belirtilmemiş', minutes: row.downMinutes, note: '' });
  }
  const sum = events.reduce((total, item) => total + item.minutes, 0);
  const target = row.downMinutes ?? sum;
  if (target > sum + 0.01) events.push({ reasonId: '', reasonName: 'İçe aktarılan / duruş farkı', minutes: target - sum, note: '' });
  if (!events.length && target > 0) events.push({ reasonId: '', reasonName: 'İçe aktarılan / belirtilmemiş', minutes: target, note: '' });
  if (events.length > 50) throw httpError(400, 'Bir üretim bölümü için en fazla 50 duruş detayı içe aktarılabilir.');
  return events;
}
function resolveReason(db, ctx, event, deps, created) {
  if (event.reasonId) {
    const byId = db.prepare('SELECT id,name,active FROM downtime_reasons WHERE id=? AND site_id=?').get(event.reasonId, ctx.siteId);
    if (byId) {
      if (!byId.active) throw httpError(400, `“${byId.name}” duruş nedeni pasif.`);
      return byId;
    }
  }
  if (!event.reasonName || event.reasonName.length < 2) throw httpError(400, 'Duruş nedeni eksik.');
  const all = db.prepare('SELECT id,name,active FROM downtime_reasons WHERE site_id=?').all(ctx.siteId);
  const reason = matchingName(all, event.reasonName, 'Duruş nedeni');
  if (reason) {
    if (!reason.active) throw httpError(400, `“${reason.name}” duruş nedeni pasif.`);
    return reason;
  }
  const reasonId = deps.id();
  db.prepare('INSERT INTO downtime_reasons(id,site_id,name,active) VALUES(?,?,?,1)').run(reasonId, ctx.siteId, event.reasonName);
  deps.audit(ctx, 'downtime_reason', reasonId, 'import', null, { name: event.reasonName });
  created.reasons++;
  return { id: reasonId, name: event.reasonName, active: 1 };
}
class DuplicateCsvRow extends Error {}
function importCsvRow(db, row, columns, rowNumber, ctx, deps) {
  const data = parseRow(row, columns, rowNumber, ctx, deps.dateInZone);
  const created = { machines: 0, products: 0, shifts: 0, reasons: 0 };
  const machine = resolveMachine(db, ctx, data, deps, created);
  const shift = resolveShift(db, ctx, data, deps, created);
  const product = resolveProduct(db, ctx, data, deps, created);
  if (data.pairIdealCycleSec) {
    const currentRate = db.prepare(`SELECT id FROM machine_product_rates WHERE machine_id=? AND product_id=? AND effective_to IS NULL`)
      .get(machine.id, product.id);
    if (!currentRate) {
      const rateId = deps.id();
      db.prepare(`INSERT INTO machine_product_rates(id,machine_id,product_id,ideal_cycle_sec,effective_from,created_by)
        VALUES(?,?,?,?,?,?)`).run(rateId, machine.id, product.id, data.pairIdealCycleSec, deps.nowIso(), ctx.userId);
      deps.audit(ctx, 'machine_product_rate', rateId, 'import', null, { machineId: machine.id, productId: product.id, idealCycleSec: data.pairIdealCycleSec });
    }
  }
  const idealCycleSecSnapshot = data.idealCycleSec || (data.pairIdealCycleSec && !db.prepare(`SELECT 1 FROM machine_product_rates WHERE machine_id=? AND product_id=? AND effective_to IS NULL`)
    .get(machine.id, product.id) ? data.pairIdealCycleSec : null) || deps.currentIdealRate(machine.id, product.id, product.defaultIdealCycleSec);
  if (!Number.isFinite(Number(idealCycleSecSnapshot)) || Number(idealCycleSecSnapshot) <= 0) throw httpError(400, 'Bu kayıt için ideal çevrim süresi bulunamadı.');
  const events = parseDowntime(data);
  const downMinutes = events.reduce((sum, item) => sum + item.minutes, 0);
  if (downMinutes >= data.plannedMinutes) throw httpError(400, 'Toplam duruş planlı süreden kısa olmalı.');
  if (!isWithinIdealRuntimeTolerance(data.totalUnits, idealCycleSecSnapshot, data.plannedMinutes - downMinutes)) {
    throw httpError(400, 'İdeal süre, net çalışma süresinin %110’unu aşıyor; adetleri, duruşları veya ideal hızı kontrol edin.');
  }
  let run = db.prepare(`SELECT id,capacity_minutes_snapshot AS capacity,allocated_minutes AS allocated
    FROM shift_runs WHERE site_id=? AND machine_id=? AND shift_id=? AND work_date=?`)
    .get(ctx.siteId, machine.id, shift.id, data.workDate);
  if (run && db.prepare('SELECT 1 FROM production_sections WHERE shift_run_id=? AND product_id=?').get(run.id, product.id)) throw new DuplicateCsvRow();
  const capacity = run ? Number(run.capacity) : Number(data.shiftCapacityMinutes || shift.plannedMinutes);
  if (!Number.isFinite(capacity) || capacity <= 0 || capacity > 1440) throw httpError(400, 'Vardiya kapasitesi geçersiz.');
  const allocated = run ? Number(run.allocated) : 0;
  if (allocated + data.plannedMinutes > capacity + 0.01) throw httpError(409, `Vardiya kapasitesi aşılır: ${allocated + data.plannedMinutes} / ${capacity} dakika.`);
  const downtime = events.map(event => ({ ...event, reason: resolveReason(db, ctx, event, deps, created) }));
  if (!run) {
    const runId = deps.id();
    db.prepare(`INSERT INTO shift_runs(id,organization_id,site_id,machine_id,shift_id,work_date,capacity_minutes_snapshot,allocated_minutes,created_by)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(runId, ctx.organizationId, ctx.siteId, machine.id, shift.id, data.workDate, capacity, 0, ctx.userId);
    run = { id: runId, capacity, allocated: 0 };
  }
  const sectionId = deps.id();
  db.prepare(`INSERT INTO production_sections(id,shift_run_id,product_id,planned_minutes,total_units,scrap_units,ideal_cycle_sec_snapshot,note,created_by,updated_by)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(sectionId, run.id, product.id, data.plannedMinutes, data.totalUnits, data.scrapUnits,
    idealCycleSecSnapshot, data.note || 'CSV içe aktarıldı', ctx.userId, ctx.userId);
  for (const event of downtime) {
    db.prepare('INSERT INTO downtime_events(id,production_section_id,reason_id,minutes,note) VALUES(?,?,?,?,?)')
      .run(deps.id(), sectionId, event.reason.id, event.minutes, event.note);
  }
  deps.audit(ctx, 'production_section', sectionId, 'import', null, {
    shiftRunId: run.id, productId: product.id, plannedMinutes: data.plannedMinutes, idealCycleSecSnapshot,
  });
  const newAllocated = allocated + data.plannedMinutes;
  db.prepare(`UPDATE shift_runs SET allocated_minutes=?,status=CASE WHEN ?>=capacity_minutes_snapshot-0.01 THEN 'complete' ELSE 'open' END WHERE id=?`)
    .run(newAllocated, newAllocated, run.id);
  return { created };
}
function importLegacyCsv(db, ctx, { csv, dryRun, id, audit, nowIso, dateInZone, currentIdealRate }) {
  if (typeof csv !== 'string' || !csv.trim()) throw httpError(400, 'CSV metni boş.');
  if (csv.length > MAX_CSV_LENGTH) throw httpError(413, 'CSV dosyası çok büyük; en fazla 900 KB yükleyin.');
  const rows = parseCsvMatrix(csv);
  if (rows.length < 2) throw httpError(400, 'CSV dosyasında veri satırı bulunamadı.');
  if (rows.length - 1 > MAX_ROWS) throw httpError(400, `Bir içe aktarmada en fazla ${MAX_ROWS} satır işlenebilir.`);
  const columns = columnsFor(rows[0]);
  if ([columns.date, columns.machine, columns.shift, columns.planned, columns.total].some(index => index < 0)
    || [columns.productCode, columns.productName, columns.product].every(index => index < 0)) {
    throw httpError(400, 'Gerekli sütunlar bulunamadı: Tarih, Makine, Vardiya, Ürün, Planlı dk ve Toplam adet.');
  }
  if (typeof dryRun !== 'boolean') throw httpError(400, 'Önizleme veya içe aktarma modu belirtilmeli.');
  const summary = {
    ok: true, mode: dryRun ? 'preview' : 'commit', totalRows: rows.length - 1,
    importedRows: 0, duplicateRows: 0, invalidRows: 0,
    newDefinitions: { machines: 0, products: 0, shifts: 0, reasons: 0 }, errors: [],
  };
  const deps = { id, audit, nowIso, dateInZone, currentIdealRate };
  const rollbackPreview = Symbol('rollback-preview');
  const batch = db.transaction(() => {
    rows.slice(1).forEach((row, index) => {
      const rowNumber = index + 2;
      try {
        const result = db.transaction(() => importCsvRow(db, row, columns, rowNumber, ctx, deps))();
        summary.importedRows++;
        for (const [key, value] of Object.entries(result.created)) summary.newDefinitions[key] += value;
      } catch (error) {
        if (error instanceof DuplicateCsvRow) summary.duplicateRows++;
        else {
          summary.invalidRows++;
          if (summary.errors.length < 100) summary.errors.push({ row: rowNumber, message: error.message || 'Satır içe aktarılamadı.' });
        }
      }
    });
    if (dryRun) throw rollbackPreview;
  });
  try { batch.immediate(); }
  catch (error) { if (error !== rollbackPreview) throw error; }
  if (summary.invalidRows > summary.errors.length) summary.errorsTruncated = summary.invalidRows - summary.errors.length;
  return summary;
}

module.exports = { importLegacyCsv };
