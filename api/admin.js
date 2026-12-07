const { getServiceClient } = require('./_supabase');
const { parseScheduleText } = require('./_schedule');
const attempts = new Map();
const crypto = require('crypto');
const { readSlotCapacity, capacityError } = require('./_capacity');
function attemptKey(req, slug) { return `${req.headers['x-forwarded-for'] || 'unknown'}:${slug || ''}`; }
function isBlocked(key) { const item = attempts.get(key); return Boolean(item && item.until > Date.now() && item.count >= 10); }
function recordFailure(key) { const item = attempts.get(key); attempts.set(key, item && item.until > Date.now() ? { ...item, count: item.count + 1 } : { count: 1, until: Date.now() + 60000 }); }
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const { tenantSlug, username, password, action, id, name, logo, scheduleText, student, slot } = req.body || {};
  const key = attemptKey(req, tenantSlug);
  if (isBlocked(key)) return res.status(429).json({ error: 'יותר מדי ניסיונות, נסו שוב בעוד דקה' });
  const supabase = getServiceClient();
  const { data: tenant } = await supabase.from('tenants').select('id,name,logo,schedule').eq('slug', tenantSlug).single();
  if (!tenant) return res.status(404).json({ error: 'TENANT_NOT_FOUND' });
  if (tenant.schedule?._disabled === true) return res.status(403).json({ error: 'החשבון מושבת. יש לפנות למנהלת המערכת.' });
  const [{ data: auth }, { data: passwordOk, error: verifyError }] = await Promise.all([
    supabase.from('tenant_auth').select('admin_email').eq('tenant_id', tenant.id).single(),
    supabase.rpc('verify_tenant_password', { p_tenant_id: tenant.id, p_password: password }),
  ]);
  const usernameOk = !auth?.admin_email || String(auth.admin_email).toLowerCase() === String(username || '').trim().toLowerCase();
  if (verifyError || !passwordOk || !usernameOk) { recordFailure(key); return res.status(401).json({ error: 'שם המשתמש או הסיסמה שגויים' }); }
  attempts.delete(key);
  if (action === 'list') {
    const [{ data: results, error: e1 }, { data: slots, error: e2 }] = await Promise.all([
      supabase.from('results').select('*').eq('tenant_id', tenant.id).order('created_at', { ascending: false }),
      supabase.from('lesson_slots').select('*').eq('tenant_id', tenant.id),
    ]);
    if (e1 || e2) return res.status(500).json({ error: (e1 || e2).message });
    const levelsBySlot = new Map(Object.entries(tenant.schedule || {}).flatMap(([level, lessons]) =>
      Array.isArray(lessons) ? lessons.map((lesson) => [lesson[0], Number(level)]) : []));
    const currentResults = (results || []).map((row) => ({ ...row, data: {
      ...(row.data || {}),
      slot: row.lesson_slot_id,
      level: row.lesson_slot_id ? (levelsBySlot.get(row.lesson_slot_id) ?? row.data?.level ?? null) : (row.data?.level ?? null),
    } }));
    return res.status(200).json({ tenant, results: currentResults, slots });
  }
  if (action === 'settings') {
    let schedule;
    try { schedule = parseScheduleText(scheduleText); } catch (error) { return res.status(400).json({ error: error.message }); }
    if (typeof name !== 'string' || name.trim().length < 2 || typeof logo !== 'string') return res.status(400).json({ error: 'יש להזין שם קונסרבטוריון תקין' });
    const nextSlots = Object.values(schedule).flat();
    const nextSlotIds = new Set(nextSlots.map((item) => item[0]));
    const nextCapacity = new Map(nextSlots.map((item) => [item[0], Number(item[5] || 8)]));
    const { data: currentSlots, error: slotsError } = await supabase
      .from('lesson_slots')
      .select('id,booked_count')
      .eq('tenant_id', tenant.id);
    if (slotsError) return res.status(500).json({ error: 'לא הצלחנו לבדוק את הקבוצות הקיימות' });
    const capacityConflict = (currentSlots || []).find((item) => nextSlotIds.has(item.id) && item.booked_count > nextCapacity.get(item.id));
    if (capacityConflict) return res.status(400).json({ error: 'לא ניתן לקבוע מגבלה נמוכה ממספר התלמידים שכבר שובצו' });
    const removedSlotIds = (currentSlots || []).filter((item) => !nextSlotIds.has(item.id)).map((item) => item.id);
    let savedLogo = logo.trim();
    if (savedLogo.startsWith('data:')) {
      const match = savedLogo.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
      if (!match) return res.status(400).json({ error: 'יש לבחור קובץ תמונה מסוג PNG, JPG או WEBP' });
      const bytes = Buffer.from(match[2], 'base64');
      if (!bytes.length || bytes.length > 1.5 * 1024 * 1024) return res.status(400).json({ error: 'הלוגו חייב להיות קטן מ־1.5MB' });
      const bucket = 'tenant-logos';
      const { error: bucketError } = await supabase.storage.createBucket(bucket, { public: true, fileSizeLimit: 1572864, allowedMimeTypes: ['image/png', 'image/jpeg', 'image/webp'] });
      if (bucketError && !/already exists|duplicate/i.test(bucketError.message)) return res.status(500).json({ error: 'לא הצלחנו להכין את אחסון הלוגו' });
      const { error: uploadError } = await supabase.storage.from(bucket).upload(`${tenant.id}/logo`, bytes, { contentType: match[1], upsert: true, cacheControl: '3600' });
      if (uploadError) return res.status(500).json({ error: 'העלאת הלוגו נכשלה: ' + uploadError.message });
      savedLogo = supabase.storage.from(bucket).getPublicUrl(`${tenant.id}/logo`).data.publicUrl + '?v=' + Date.now();
    }
    let unassignedCount = 0;
    if (removedSlotIds.length) {
      const { data: affectedResults, error: resultsError } = await supabase
        .from('results')
        .select('id,data')
        .eq('tenant_id', tenant.id)
        .in('lesson_slot_id', removedSlotIds);
      if (resultsError) return res.status(500).json({ error: 'לא הצלחנו לעדכן את שיבוצי התלמידים' });
      unassignedCount = (affectedResults || []).length;
      const updates = await Promise.all((affectedResults || []).map((row) => supabase
        .from('results')
        .update({ lesson_slot_id: null, data: { ...(row.data || {}), slot: null } })
        .eq('id', row.id)
        .eq('tenant_id', tenant.id)));
      if (updates.some(({ error }) => error)) return res.status(500).json({ error: 'לא הצלחנו לבטל את השיבוצים לקבוצות שנמחקו' });
      const { error: resetError } = await supabase
        .from('lesson_slots')
        .update({ booked_count: 0 })
        .eq('tenant_id', tenant.id)
        .in('id', removedSlotIds);
      if (resetError) return res.status(500).json({ error: 'לא הצלחנו לפנות את הקבוצות שנמחקו' });
    }
    const { error } = await supabase.rpc('update_tenant_settings', { p_tenant_id: tenant.id, p_name: name, p_logo: savedLogo, p_schedule: schedule });
    if (error) return res.status(400).json({ error: error.message.includes('OCCUPIED_SLOT_REMOVAL') ? 'לא ניתן להסיר קבוצה שכבר משובצים אליה תלמידים' : error.message.includes('CAPACITY_BELOW_BOOKED') ? 'לא ניתן לקבוע מגבלה נמוכה ממספר התלמידים שכבר שובצו' : error.message });
    return res.status(200).json({ ok: true, unassignedCount });
  }
  if (action === 'create-student') {
    const input = student || {};
    const fullName = String(input.fullName || '').trim().slice(0, 200);
    const instrument = String(input.instrument || '').trim().slice(0, 100);
    const studentPhone = String(input.studentPhone || '').trim().slice(0, 50);
    const email = String(input.email || '').trim().slice(0, 200);
    if (!fullName || !instrument || (!studentPhone && !email)) return res.status(400).json({ error: 'יש להזין שם, כלי נגינה וטלפון או דוא״ל' });
    const diagnostic = input.diagnostic ? Number(input.diagnostic) : null;
    const level = input.level ? Number(input.level) : null;
    const row = { id: crypto.randomUUID(), created: new Date().toISOString(), fullName, age: String(input.age || '').trim().slice(0, 20), instrument, studentPhone, email, diagnostic: Number.isInteger(diagnostic) ? diagnostic : null, level: Number.isInteger(level) ? level : null, total: 0, scores: {}, slot: null, waitlist: false, status: 'פעיל' };
    const { error } = await supabase.from('results').insert({ id: row.id, status: 'פעיל', lesson_slot_id: null, data: row, tenant_id: tenant.id });
    if (error) return res.status(400).json({ error: error.message });
    return res.status(201).json({ ok: true, student: row });
  }
  if (action === 'delete') {
    const { data: row, error: e1 } = await supabase.from('results').select('lesson_slot_id,status').eq('id', id).eq('tenant_id', tenant.id).single();
    if (e1) return res.status(404).json({ error: 'התוצאה לא נמצאה' });
    if (row.status === 'נמחק') return res.status(200).json({ ok: true });
    const { data: deleted, error: e2 } = await supabase.from('results').update({ status: 'נמחק' }).eq('id', id).eq('tenant_id', tenant.id).neq('status', 'נמחק').select('id').maybeSingle();
    if (e2) return res.status(500).json({ error: e2.message });
    if (!deleted) return res.status(200).json({ ok: true });
    if (row.lesson_slot_id) { const { error: releaseError } = await supabase.rpc('release_slot', { p_tenant_id: tenant.id, p_slot: row.lesson_slot_id }); if (releaseError) return res.status(500).json({ error: 'לא הצלחנו לעדכן את תפוסת הקבוצה' }); }
    return res.status(200).json({ ok: true });
  }
  if (action === 'restore') {
    const { data: row, error: findError } = await supabase.from('results').select('lesson_slot_id,status,data').eq('id', id).eq('tenant_id', tenant.id).single();
    if (findError || !row) return res.status(404).json({ error: 'התוצאה לא נמצאה' });
    // Retrying restoration of an active student must not reserve another seat.
    if (row.status !== 'נמחק') return res.status(200).json({ ok: true });
    let restoredSlot = row.lesson_slot_id;
    if (restoredSlot) {
      const target = await readSlotCapacity(supabase, tenant, restoredSlot);
      if (target.error) return res.status(503).json({ error: target.error });
      if (!target.in_sync) return res.status(409).json(capacityError(target));
      if (target.booked_count >= target.capacity) restoredSlot = null;
      else {
        const { data: claimed, error: claimError } = await supabase.from('lesson_slots').update({ booked_count: target.booked_count + 1 }).eq('tenant_id', tenant.id).eq('id', restoredSlot).eq('booked_count', target.booked_count).select('id').maybeSingle();
        if (claimError || !claimed) restoredSlot = null;
      }
    }
    const data = { ...(row.data || {}), status: 'פעיל', slot: restoredSlot };
    const { data: restored, error } = await supabase.from('results').update({ status: 'פעיל', lesson_slot_id: restoredSlot, data }).eq('id', id).eq('tenant_id', tenant.id).eq('status', 'נמחק').select('id').maybeSingle();
    if (error || !restored) {
      if (restoredSlot) await supabase.rpc('release_slot', { p_tenant_id: tenant.id, p_slot: restoredSlot });
      return res.status(error ? 400 : 409).json({ error: error?.message || 'הרישום השתנה בינתיים. רעננו את הדף ונסו שוב.' });
    }
    return res.status(200).json({ ok: true });
  }
  if (action === 'move' || action === 'unassign') {
    const destination = action === 'unassign' ? null : slot;
    const { data: row, error: findError } = await supabase.from('results').select('lesson_slot_id,status,data').eq('id', id).eq('tenant_id', tenant.id).single();
    if (findError || !row || row.status === 'נמחק') return res.status(404).json({ error: 'התוצאה לא נמצאה' });
    const destinationLevel = destination == null ? null : Object.entries(tenant.schedule || {})
      .find(([, lessons]) => Array.isArray(lessons) && lessons.some((lesson) => lesson[0] === destination))?.[0];
    if (destination && !destinationLevel) return res.status(400).json({ error: 'המועד שנבחר אינו קיים במערכת השעות' });
    // Saving the current group again must not release its existing place.
    if ((destination || null) === (row.lesson_slot_id || null)) return res.status(200).json({ ok: true });
    let claimedDestination = false;
    if (destination && destination !== row.lesson_slot_id) {
      const target = await readSlotCapacity(supabase, tenant, destination);
      if (target.error) return res.status(503).json({ error: target.error });
      if (!target.in_sync || target.actual_count >= target.capacity) return res.status(409).json(capacityError(target));
      const { data: claimed, error: claimError } = await supabase.from('lesson_slots').update({ booked_count: target.booked_count + 1 }).eq('tenant_id', tenant.id).eq('id', destination).eq('booked_count', target.booked_count).select('id').maybeSingle();
      if (claimError) return res.status(503).json({ error: 'לא ניתן לבדוק ולשמור את תפוסת הקבוצה כרגע. נסו שוב.' });
      if (!claimed) {
        const current = await readSlotCapacity(supabase, tenant, destination);
        if (current.error) return res.status(503).json({ error: current.error });
        return res.status(409).json(current.actual_count >= current.capacity || !current.in_sync
          ? capacityError(current)
          : { error: 'השיבוץ השתנה בינתיים. רעננו את הדף ונסו שוב.', ...current });
      }
      claimedDestination = true;
    }
    const data = { ...(row.data || {}), slot: destination, level: destinationLevel ? Number(destinationLevel) : null, waitlist: false };
    let update = supabase.from('results').update({ lesson_slot_id: destination, data }).eq('id', id).eq('tenant_id', tenant.id);
    update = row.lesson_slot_id == null ? update.is('lesson_slot_id', null) : update.eq('lesson_slot_id', row.lesson_slot_id);
    const { data: updated, error } = await update.select('id').maybeSingle();
    if (error || !updated) {
      if (claimedDestination) await supabase.rpc('release_slot', { p_tenant_id: tenant.id, p_slot: destination });
      return res.status(error ? 400 : 409).json({ error: error?.message || 'השיבוץ השתנה בינתיים. רעננו את הדף ונסו שוב.' });
    }
    if (row.lesson_slot_id) {
      const { error: releaseError } = await supabase.rpc('release_slot', { p_tenant_id: tenant.id, p_slot: row.lesson_slot_id });
      if (releaseError) return res.status(500).json({ error: 'השיבוץ נשמר, אך לא הצלחנו לעדכן את תפוסת הקבוצה הקודמת' });
    }
    return res.status(200).json({ ok: true });
  }
  if (action === 'update-student') {
    const { data: existing, error: findError } = await supabase.from('results').select('data').eq('id', id).eq('tenant_id', tenant.id).single();
    if (findError || !existing) return res.status(404).json({ error: 'התוצאה לא נמצאה' });
    const allowed = ['fullName', 'age', 'instrument', 'studentPhone', 'email'];
    const next = { ...(existing.data || {}) };
    for (const field of allowed) {
      if (Object.prototype.hasOwnProperty.call(student || {}, field)) next[field] = String(student[field] || '').trim().slice(0, 200);
    }
    if (!next.fullName || !next.instrument || (!next.studentPhone && !next.email)) return res.status(400).json({ error: 'יש להשאיר שם, כלי נגינה וטלפון או דוא״ל' });
    const { error } = await supabase.from('results').update({ data: next }).eq('id', id).eq('tenant_id', tenant.id);
    if (error) return res.status(500).json({ error: error.message });
    return res.status(200).json({ ok: true });
  }
  return res.status(400).json({ error: 'פעולה לא מוכרת' });
};
