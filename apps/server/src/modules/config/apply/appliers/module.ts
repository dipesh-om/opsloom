import type { Change } from '@wb/config-format';
import type { ApplyEnv, KindApplier } from '../kind-applier';
import { asApp } from './util';

type ModuleFile = ApplyEnv['st']['desired']['settings']['modules'][number];

const FIELDS = ['name', 'description', 'icon', 'color', 'position'] as const;

/**
 * Modules. The package holds them inside `workspace/settings.yaml`, so the diff reports one `settings` change and never a module change: the
 * engine reads the module list of both sides and hands each difference here as a change of kind `module` (rank before roles and tables).
 *
 * A new module gets the default grants the builder seeds (`member`: view and comment). The package says what each role may do in a module,
 * so the seeded grant of `member` is taken away unless the package's `member` role grants it (the role applier then sets it exactly).
 */
export const moduleApplier: KindApplier = {
  kind: 'module',
  async apply(change: Change, env) {
    const des = env.st.desired.settings.modules.find((m) => m.key === change.key);
    if (change.op === 'remove') {
      await env.svc.tables.deleteModuleInTx(env.tx, env.ctx, env.st.moduleId(change.key));
      env.st.ids.modules.delete(change.key);
      return;
    }
    if (!des) return;
    if (change.op === 'add') {
      const { id } = await env.svc.tables.createModuleInTx(env.tx, env.ctx, {
        key: des.key,
        name: des.name,
        ...(des.description != null ? { description: des.description } : {}),
        ...(des.icon != null ? { icon: des.icon } : {}),
        ...(des.color != null ? { color: des.color } : {}),
        position: des.position,
      });
      env.st.ids.modules.set(des.key, id);
      const granted = env.st.desired.roles.member?.moduleAccess?.some((a) => a.module === des.key) ?? false;
      if (!granted) await asApp(env, async () => void env.st.addPost((await env.svc.grants.putModuleGrantInTx(env.tx, env.ctx, id, 'member', { actions: [], scopes: {} })).post));
      return;
    }
    const cur = env.st.current.settings.modules.find((m) => m.key === change.key);
    const id = env.st.moduleId(change.key);
    const req: Record<string, unknown> = {};
    for (const f of FIELDS) if ((cur as ModuleFile | undefined)?.[f] !== des[f]) req[f] = des[f] ?? null;
    if (Object.keys(req).length > 0) await env.svc.tables.updateModuleInTx(env.tx, env.ctx, id, req);
  },
};
