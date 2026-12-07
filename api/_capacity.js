async function readSlotCapacity(supabase, tenant, slotId) {
  const [{ data: slot, error: slotError }, { count, error: countError }] = await Promise.all([
    supabase.from('lesson_slots').select('id,booked_count,capacity').eq('tenant_id', tenant.id).eq('id', slotId).single(),
    supabase.from('results').select('id', { count: 'exact', head: true }).eq('tenant_id', tenant.id).eq('lesson_slot_id', slotId).neq('status', 'נמחק'),
  ]);
  if (slotError || countError || !slot || count == null) return { error: 'לא ניתן לאמת את מספר המשובצים והמכסה כרגע. נסו שוב.' };
  const configured = Object.values(tenant.schedule || {}).filter(Array.isArray).flat().find(item => item[0] === slotId);
  const configuredCapacity = configured ? Number(configured[5] ?? 8) : null;
  return {
    id: slotId, booked_count: slot.booked_count, capacity: slot.capacity,
    actual_count: count, configured_capacity: configuredCapacity,
    in_sync: count === slot.booked_count && configuredCapacity === slot.capacity,
  };
}

function capacityError(slot) {
  const detail = `${slot.actual_count} תלמידים משובצים מתוך מכסה של ${slot.capacity}`;
  return {
    ...slot,
    error: slot.in_sync ? `הקבוצה מלאה: ${detail}.`
      : `נתוני הקבוצה אינם מסונכרנים: ${detail}; מונה התפוסה הוא ${slot.booked_count}, והמכסה בלוח הבקרה היא ${slot.configured_capacity ?? 'לא הוגדרה'}. יש לבדוק את הסנכרון ולנסות שוב.`,
  };
}

module.exports = { readSlotCapacity, capacityError };
