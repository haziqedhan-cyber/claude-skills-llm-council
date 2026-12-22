import { docSchemas, type Doc, type DocType, type State } from './schema.ts';

export interface SetupFile { format: 'duit-kita-setup'; version: 1; referenceDate: string; members?: { owner?: string; partner?: string }; docs: { type: string; id: string; data: unknown }[] }

/** Swap the '@owner' and '@partner' placeholders for real member ids, then validate every record. */
export function readSetup(file: unknown, ids: { owner: string; partner: string }): { docs: Doc[]; errors: string[]; file: SetupFile } {
  const f = file as SetupFile;
  if (!f || f.format !== 'duit-kita-setup' || f.version !== 1 || !Array.isArray(f.docs) || f.docs.length > 2000) throw new Error('This is not a Duit Kita setup file.');
  const swap = (v: unknown): unknown => v === '@owner' ? ids.owner : v === '@partner' ? ids.partner : Array.isArray(v) ? v.map(swap) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)])) : v;
  const out: Doc[] = []; const errors: string[] = []; const seen = new Set<string>();
  for (const d of f.docs) {
    const schema = docSchemas[d?.type as DocType];
    if (!schema || typeof d.id !== 'string' || !/^[\w:.\-]{1,64}$/.test(d.id)) { errors.push(`Unknown record ${String(d?.type)} ${String(d?.id)}`); continue; }
    if (seen.has(d.id)) { errors.push(`${d.id} appears twice`); continue; }
    seen.add(d.id);
    const r = schema.safeParse(swap(d.data));
    if (!r.success) errors.push(`${d.type} ${d.id}: ${r.error.issues[0].path.join('.')} ${r.error.issues[0].message}`);
    else out.push({ id: d.id, type: d.type as DocType, version: 1, data: r.data } as Doc);
  }
  return { docs: out, errors, file: f };
}
export function setupState(file: unknown): State {
  const f = file as SetupFile; const { docs, errors } = readSetup(file, { owner: 'mo', partner: 'mp' }); if (errors.length) throw new Error(errors.join('; '));
  return { rev: 1, household: { id: 'h', name: 'Home' }, me: 'mo', docs, txs: [], states: [], marks: [],
    members: [{ id: 'mo', name: f.members?.owner ?? 'Owner', role: 'owner', linked: true }, { id: 'mp', name: f.members?.partner ?? 'Partner', role: 'partner', linked: false }] };
}
