// The people of an import: each person of people.json is linked to the one global user with their phone or email, or created with the source id
// (the target's helper `private.link_or_create_user`, which the owner login passes as its third gate). The answer is the user map: source id ->
// target id. A refusal, an email-only match for a person who has a phone, or two sources on one target stops the import; the messages hold counts,
// never a phone, an email or a name.
import { MoveError } from './errors';
import type { Query } from './export';
import type { Person } from './people';
import { buildUserMap, type UserMap } from './user-map';

export interface PeopleCounts {
  created: number;
  linked: number;
  /** linked to a user with another id than the source's: every user place of the rows is rewritten */
  mapped: number;
}

export async function mapPeople(db: Query, ws: string, people: Person[]): Promise<{ map: UserMap; counts: PeopleCounts }> {
  const counts: PeopleCounts = { created: 0, linked: 0, mapped: 0 };
  const refused = new Map<string, number>();
  const pairs: [string, string][] = [];
  for (const p of people) {
    const r = (await db.query('select outcome, user_id::text as user_id, matched_by from private.link_or_create_user($1::uuid, $2, $3, $4, $5::uuid)', [ws, p.phone, p.email, '', p.id])).rows[0] as
      | { outcome: string; user_id: string | null; matched_by: string | null }
      | undefined;
    if (!r || r.outcome === 'refused') {
      const why = r?.matched_by ?? 'no_answer';
      refused.set(why, (refused.get(why) ?? 0) + 1);
      continue;
    }
    if (r.outcome === 'linked' && r.matched_by === 'email' && p.phone) {
      refused.set('email_only_match', (refused.get('email_only_match') ?? 0) + 1);
      continue;
    }
    const target = r.user_id!;
    if (r.outcome === 'created') counts.created++;
    else counts.linked++;
    if (target.toLowerCase() !== p.id.toLowerCase()) counts.mapped++;
    pairs.push([p.id, target]);
  }
  if (refused.size > 0) {
    const list = [...refused].map(([why, n]) => `${why}: ${n}`).join(', ');
    throw new MoveError('person_refused', `${[...refused.values()].reduce((a, b) => a + b, 0)} people cannot be linked or created (${list})`);
  }
  return { map: buildUserMap(pairs), counts };
}
