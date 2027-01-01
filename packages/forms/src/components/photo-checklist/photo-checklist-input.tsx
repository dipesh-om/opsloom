"use client";

import * as React from "react";
import { CameraIcon, RotateCcwIcon, XIcon } from "lucide-react";
import {
  FILE_LIMITS,
  PHOTO_CHECKLIST_LIMITS,
  PHOTO_MIMES,
  isPhotoMime,
  type ChecklistShot,
  type PhotoChecklistOptions,
  type PhotoChecklistValue,
  type PhotoRef,
} from "@wb/types";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@wb/ui/components/alert-dialog";
import { Button } from "@wb/ui/components/button";
import { cn } from "@wb/ui/lib/utils";
import { FilePreview, ImageLightbox } from "@wb/core/table-grid/image-preview";
import { isPreviewableImage } from "@wb/core/image-preview";
import { addPhoto, addPhotoCapped, removePhoto, setNa, setPhotoRemark, setShotRemark, setVerdict, totalPhotos } from "./draft";
import { compareView, uploadGate, uploadStatusText } from "./checklist-model";
import { checklistDirty } from "./dirty";
import { pendingLockName } from "./form-scope";
import { createLatestValue } from "./latest-value";
import { PENDING_MAX_AGE_MS, idbPendingStore, serialPendingStore, type PendingStore } from "./pending-store";
import { resizePhoto } from "./resize";
import { restoreAction } from "./restore-plan";
import { createUploadQueue, type QueueItem } from "./upload-queue";
import type { PhotoTarget } from "./upload-photo";

const ACCEPT = PHOTO_MIMES.join(",") + ",.heic,.heif";
let sharedStore: PendingStore | null | undefined;
/** The device store (serialised so a remove never loses a race with a put), or null where the browser has none. */
export const pendingStore = (): PendingStore | null => {
  if (sharedStore === undefined) {
    try {
      const idb = idbPendingStore();
      sharedStore = idb && serialPendingStore(idb);
    } catch {
      sharedStore = null;
    }
  }
  return sharedStore;
};

const onlineSubscribe = (fn: () => void) => {
  window.addEventListener("online", fn);
  window.addEventListener("offline", fn);
  return () => {
    window.removeEventListener("online", fn);
    window.removeEventListener("offline", fn);
  };
};
const useOnline = () => React.useSyncExternalStore(onlineSubscribe, () => navigator.onLine, () => true);

const TARGET = "min-h-11 min-w-11 sm:min-h-8 sm:min-w-8"; // 44px touch targets on phones

export type UploadStatus = { pending: number; failed: number; online: boolean; blocker: string | undefined; invalid: string | undefined };

/** Whose device holds the unsaved photos of this checklist (see pending-store.ts). Without it photos are not kept on the device. */
export type DeviceScope = { userId: string; workspaceId: string; scope: string };

export type PhotoChecklistHandle = {
  /** Cancels running uploads, drops the device copies and the local previews (Discard). The caller sets the value back. */
  reset(): void;
};

export type PhotoChecklistInputProps = {
  options: PhotoChecklistOptions;
  /** The checklist as it is now (the draft). The input is controlled: every change goes through `onChange`. */
  value: PhotoChecklistValue | null;
  /** The host's own answer to "are there unsaved changes" (the record page's save cycle). Without it the draft is compared with `baseline`. */
  dirty?: boolean;
  /** What the server row holds, if there is one. Photos in it are served by the row; the rest only live in this page. */
  baseline?: PhotoChecklistValue | null;
  /** An earlier checklist, shown read-only per shot. null or absent = nothing to compare. */
  compare?: PhotoChecklistValue | null;
  /** false = read-only view (thumbnails and status only). */
  editable: boolean;
  /** Uploads one (already resized) photo for a shot and returns its stored reference. Throws an Error with a user message on failure. */
  upload: (file: File, shotId: string, signal: AbortSignal) => Promise<PhotoRef>;
  onChange: (next: PhotoChecklistValue | null) => void;
  /** The column key: names the test ids and ids of the controls. */
  name: string;
  /** Where stored photos can be opened from (their table, row and column); without it a photo not on the row shows a name only. */
  target?: PhotoTarget | null;
  device?: DeviceScope | null;
  /** The checklist must be complete for `status.invalid` to be empty (a required form field). */
  required?: boolean;
  /** Show the lines still to do (default true). */
  showShortfalls?: boolean;
  /** Told when uploads start or finish, so the host can keep its submit off. */
  onStatus?: (status: UploadStatus) => void;
  /** Shown inside the input after the status line (the record page puts its Save and Discard here). */
  footer?: React.ReactNode;
  ref?: React.Ref<PhotoChecklistHandle>;
};

/**
 * Photo checklist input (CE-O3): groups of shots, photos per shot (in-memory upload queue, 2 at a time, retry on failure),
 * N/A per shot, an Ok / Not Ok verdict per group, and the lines still to do. It has no table or row of its own and no save:
 * the record page editor and the form field each own the value and pass `upload`. The server re-checks everything; this only mirrors the rules.
 */
export function PhotoChecklistInput({ options, value, baseline = null, dirty: hostDirty, compare = null, editable, upload, onChange, name, target = null, device = null, required = false, showShortfalls = true, onStatus, footer, ref }: PhotoChecklistInputProps) {
  const online = useOnline();
  const [restored, setRestored] = React.useState(0);
  const [uidByPath] = React.useState(() => new Map<string, string>()); // uploaded photo path -> its device copy (handlers only)
  const scope = device?.scope ?? null;
  // device copies picked, restored or removed here: a restore that read them earlier must not bring them back or queue them again
  const knownUids = React.useRef(new Set<string>());
  // delete device copies (never throws: the store is a convenience, not the source of truth)
  const dropDevice = (uids: (string | undefined)[]) => {
    uids.forEach((u) => u && knownUids.current.add(u));
    const store = pendingStore();
    if (store) uids.forEach((u) => u && void store.remove(u).catch(() => undefined));
  };
  const [keptOnDevice, setKeptOnDevice] = React.useState(true); // false = this browser would not store the photos
  const resetCount = React.useRef(0); // counts Discards: a restore that started before one must not hand over what it read
  const [epoch, setEpoch] = React.useState(0); // bumped on reset: remount the remark inputs so they drop the discarded text
  const [shotError, setShotError] = React.useState<Record<string, string>>({});
  const [naAsk, setNaAsk] = React.useState<{ id: string; label: string } | null>(null);
  const [urls, setUrls] = React.useState<Record<string, string>>({}); // path -> object URL of a photo not saved on the row yet
  const urlRef = React.useRef<Record<string, string>>({}); // mirror of urls for handlers and cleanup (never read in render)
  React.useEffect(() => {
    urlRef.current = urls;
  }, [urls]);
  const inputs = React.useRef(new Map<string, HTMLInputElement>());

  // The latest value for handlers that run later (an upload finishing). Each change updates it at once, and a render that
  // still shows an older prop (the queue's re-render runs before the parent's) does not roll it back: the prop only replaces
  // it when the prop itself is a new value. So two photos that finish before the parent renders both land.
  const latest = React.useRef(createLatestValue(value)).current;
  latest.sync(value);
  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;
  const uploadRef = React.useRef(upload);
  uploadRef.current = upload;
  const optionsRef = React.useRef(options);
  optionsRef.current = options;
  const maxOf = (shot: string) => optionsRef.current.groups.flatMap((g) => g.shots).find((x) => x.id === shot)?.max ?? PHOTO_CHECKLIST_LIMITS.defaultMaxPhotos;
  const emit = (next: PhotoChecklistValue | null) => {
    latest.emit(next);
    onChangeRef.current(next);
  };
  const edit = (f: (v: PhotoChecklistValue | null) => PhotoChecklistValue) => emit(f(latest.current()));

  const dirty = checklistDirty(value, baseline, hostDirty);

  const forget = (path: string) => {
    const u = urlRef.current[path];
    if (!u) return;
    URL.revokeObjectURL(u);
    setUrls((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => k !== path)));
  };
  const forgetAll = () => {
    Object.values(urlRef.current).forEach((u) => URL.revokeObjectURL(u));
    setUrls({});
  };

  React.useEffect(() => () => Object.values(urlRef.current).forEach((u) => URL.revokeObjectURL(u)), []);
  // saved photos are served by the row now: release the local previews once nothing is unsaved
  React.useEffect(() => {
    if (!dirty) Object.values(urlRef.current).forEach((u) => URL.revokeObjectURL(u));
  }, [dirty]);

  // finished-but-unsaved photos are only in this page: warn before it goes away
  React.useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty]);

  const [queue] = React.useState(() => {
    const q: ReturnType<typeof createUploadQueue<{ ref: PhotoRef; file: File }>> = createUploadQueue<{ ref: PhotoRef; file: File }>({
      concurrency: 2,
      gate: () => navigator.onLine,
      upload: async (original, shotId, signal) => {
        const file = await resizePhoto(original);
        return { ref: await uploadRef.current(file, shotId, signal), file };
      },
      // only a still-queued item gets here: a cancelled or discarded upload never touches the value
      onDone: (item, { ref, file }) => {
        const next = addPhotoCapped(latest.current(), item.key, ref, maxOf(item.key));
        if (!next) {
          // the shot filled up meanwhile (a late or repeated upload): the photo goes, with its device copy
          dropDevice([item.uid]);
          q.remove(item.id);
          return;
        }
        if (isPreviewableImage(ref.mime)) {
          const u = URL.createObjectURL(file);
          setUrls((prev) => ({ ...prev, [ref.path]: u }));
        }
        // the device copy stays until the checklist is saved: the uploaded ref only lives in the value until then
        uidByPath.set(ref.path, item.uid);
        void pendingStore()?.markUploaded(item.uid, ref).catch(() => undefined);
        if (next !== latest.current()) emit(next);
        q.remove(item.id);
      },
    });
    return q;
  });
  const items = React.useSyncExternalStore(queue.subscribe, queue.items, queue.items);

  // the connection is back: start what waited and retry what failed while it was down
  React.useEffect(() => {
    if (!online) return;
    queue.retryAll();
    queue.kick();
  }, [online, queue]);

  // Photos picked earlier on this device that are not saved on the row (reload, crash, dead connection): uploaded ones go
  // back into the value, the rest are queued again. One tab at a time restores a record (Web Locks, where available).
  const shotKey = JSON.stringify(options.groups.flatMap((g) => g.shots.map((x) => [x.id, x.max ?? PHOTO_CHECKLIST_LIMITS.defaultMaxPhotos])));
  const savedKey = JSON.stringify(Object.values(baseline?.shots ?? {}).flatMap((x) => x.photos.map((p) => p.path)));
  React.useEffect(() => {
    const store = pendingStore();
    if (!store || !scope || !editable) return;
    let live = true;
    let release: (() => void) | undefined;
    const max = new Map<string, number>(JSON.parse(shotKey));
    const saved = new Set<string>(JSON.parse(savedKey));
    const queued = (shot: string) => queue.items().filter((i) => i.key === shot && i.state !== "failed").length;
    const restore = async () => {
      const generation = resetCount.current;
      await store.prune(PENDING_MAX_AGE_MS);
      const entries = await store.list(scope);
      // Discard while the read was in flight: its device copies are gone, what it read must not come back
      if (!live || generation !== resetCount.current) return;
      let n = 0;
      for (const e of entries) {
        const act = restoreAction(e, { known: knownUids.current, saved, max, value: latest.current(), queued });
        if (act.do === "skip") continue;
        try {
          if (act.do === "drop") throw new Error("stale");
          if (act.do === "add") {
            const ref = act.ref;
            if (isPreviewableImage(ref.mime)) {
              const u = URL.createObjectURL(e.file);
              setUrls((prev) => ({ ...prev, [ref.path]: u }));
            }
            uidByPath.set(ref.path, e.uid);
            const cur = latest.current();
            if (!cur?.shots[e.key]?.photos.some((p) => p.path === ref.path)) emit(addPhoto(cur, e.key, ref));
          } else queue.add(e.key, new File([e.file], e.name, { type: e.type }), e.uid);
          knownUids.current.add(e.uid);
          n++;
        } catch {
          void store.remove(e.uid).catch(() => undefined); // a corrupt, old or already-saved entry is dropped, the rest still restore
        }
      }
      if (n) setRestored(n);
    };
    const run = () => restore().catch(() => undefined);
    let retry: ReturnType<typeof setTimeout> | undefined;
    const claim = (attempt: number) => {
      void navigator.locks.request(pendingLockName(scope), { ifAvailable: true }, (lock) => {
        if (!live) return;
        if (!lock) {
          // another tab holds this record (or the page we came from is still letting go): look again a few times
          if (attempt < 4) retry = setTimeout(() => claim(attempt + 1), 1500);
          return;
        }
        void run();
        return new Promise<void>((resolve) => (release = resolve)); // held while this input is open
      });
    };
    if (navigator.locks) claim(0);
    else void run();
    return () => {
      live = false;
      clearTimeout(retry);
      release?.();
      // abort what is running: nothing lands on an unmounted input; a re-run of this restore picks those copies up again
      queue.items().forEach((i) => (knownUids.current.delete(i.uid), queue.remove(i.id)));
    };
    // `savedKey` changes after a save; the restore only needs to run again for a different record
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, editable, shotKey, queue]);

  // the checklist holding an uploaded photo is saved: the device copy has done its job
  React.useEffect(() => {
    const store = pendingStore();
    if (!store || !scope) return;
    const saved = new Set<string>(JSON.parse(savedKey));
    if (!saved.size) return;
    void store
      .list(scope)
      .then((entries) => entries.filter((e) => e.ref && saved.has(e.ref.path)).forEach((e) => void store.remove(e.uid).catch(() => undefined)))
      .catch(() => undefined);
  }, [scope, savedKey]);

  React.useImperativeHandle(ref, () => ({
    reset() {
      resetCount.current++;
      queue.items().forEach((i) => queue.remove(i.id)); // aborts the running ones; none can land afterwards
      if (scope) void pendingStore()?.removeScope(scope).catch(() => undefined);
      uidByPath.clear();
      forgetAll();
      setEpoch((n) => n + 1);
      setShotError({});
    },
  }));

  const draft = value;
  const pending = items.filter((i) => i.state === "queued" || i.state === "uploading").length;
  const failed = items.filter((i) => i.state === "failed").length;
  const gate = uploadGate(options, draft, pending, required);
  const shortfalls = gate.shortfalls;
  const blocker = gate.uploading ? "Wait for the photos to finish uploading." : gate.invalid;
  const photosInCell = totalPhotos(draft) + pending;
  const earlier = compareView(options, compare);

  const statusKey = `${pending}|${failed}|${online}|${blocker ?? ""}|${gate.invalid ?? ""}`;
  React.useEffect(() => {
    onStatus?.({ pending, failed, online, blocker, invalid: gate.invalid });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusKey]);

  const addFiles = (shot: ChecklistShot, files: FileList | null) => {
    if (!files) return;
    const max = shot.max ?? PHOTO_CHECKLIST_LIMITS.defaultMaxPhotos;
    let have = (draft?.shots[shot.id]?.photos.length ?? 0) + items.filter((i) => i.key === shot.id && i.state !== "failed").length;
    let total = photosInCell;
    const problems: string[] = [];
    for (const f of Array.from(files)) {
      if (have >= max) problems.push(`At most ${max} photo${max === 1 ? "" : "s"} for ${shot.label}.`);
      else if (total >= PHOTO_CHECKLIST_LIMITS.photosPerCell) problems.push(`At most ${PHOTO_CHECKLIST_LIMITS.photosPerCell} photos in all.`);
      else if (!isPhotoMime(f.type, f.name)) problems.push(`${f.name} is not a photo type that is allowed.`);
      else if (f.size > FILE_LIMITS.maxBytes) problems.push(`${f.name} is over ${Math.round(FILE_LIMITS.maxBytes / (1024 * 1024))} MB.`);
      else {
        have++;
        total++;
        const uid = crypto.randomUUID();
        knownUids.current.add(uid); // its upload can land before a late restore reads it back: that read must leave it alone
        queue.add(shot.id, f, uid);
        let kept = false;
        try {
          const store = pendingStore();
          if (store && device) {
            kept = true;
            void navigator.storage?.persist?.().catch(() => undefined); // asks the browser not to evict the photos
            void store
              .put({ uid, userId: device.userId, workspaceId: device.workspaceId, scope: device.scope, key: shot.id, file: f, name: f.name, type: f.type, savedAt: Date.now() })
              .then(() => setKeptOnDevice(true))
              .catch(() => setKeptOnDevice(false));
          }
        } catch {
          kept = false; // indexedDB can throw synchronously in some private modes
        }
        if (!kept) setKeptOnDevice(false);
        continue;
      }
    }
    setShotError((e) => ({ ...e, [shot.id]: [...new Set(problems)].join(" ") }));
  };

  const savedPaths = new Set(Object.values(baseline?.shots ?? {}).flatMap((x) => x.photos.map((p) => p.path)));
  const isUnsaved = (path: string) => !savedPaths.has(path);
  const textThumb = (size: string, text: string) => (
    <div className={cn(size, "flex items-center justify-center overflow-hidden rounded-md border bg-muted p-1 text-center text-[10px] leading-tight text-muted-foreground")}>{text}</div>
  );
  const photoThumb = (p: PhotoRef, size = "size-16") => {
    const url = dirty ? urls[p.path] : undefined;
    if (url) return <ImageLightbox url={url} name={p.name} className={cn(size, "overflow-hidden rounded-md border")} />;
    // not on the row yet and no browser preview (HEIC/HEIF): the download route cannot serve it until the checklist is saved
    if (!isPreviewableImage(p.mime) && isUnsaved(p.path)) return textThumb(size, `${p.mime === "image/heif" ? "HEIF" : "HEIC"}, preview after save`);
    if (!target) return textThumb(size, p.name);
    return <FilePreview tableId={target.tableId} rowId={target.rowId} columnId={target.columnId} file={p} variant="thumb" />;
  };
  const earlierThumb = (p: PhotoRef) => (target ? <FilePreview tableId={target.tableId} rowId={target.rowId} columnId={target.columnId} file={p} variant="thumb" /> : textThumb("size-16", p.name));

  return (
    <div data-testid={`photo-checklist-${name}`} className="space-y-4">
      {editable && !online && (
        <p role="status" data-testid="checklist-offline" className="rounded-md bg-warning-subtle p-2 text-sm text-warning-foreground">
          You are offline. Photos you add are kept on this device and upload when the connection returns.
        </p>
      )}
      {editable && restored > 0 && (
        <p role="status" data-testid="checklist-restored" className="rounded-md border bg-muted p-2 text-sm">
          {restored} photo{restored === 1 ? " that was" : "s that were"} not saved yet {restored === 1 ? "was" : "were"} restored from this device. Check them, then save the checklist.
          <Button variant="ghost" size="sm" className={cn("ml-2", TARGET)} onClick={() => setRestored(0)}>
            Dismiss
          </Button>
        </p>
      )}
      {editable && !keptOnDevice && (
        <p role="status" data-testid="checklist-not-kept" className="text-xs text-destructive">
          This browser would not keep the photos on the device: stay on this page until they have uploaded.
        </p>
      )}
      {options.groups.map((g) => {
        const gid = `${name}-${g.id}`;
        const verdict = draft?.groups?.[g.id]?.verdict;
        return (
          <fieldset key={g.id} className="space-y-3 rounded-lg border p-3" data-testid={`checklist-group-${g.id}`}>
            <legend className="px-1 text-sm font-semibold">{g.title}</legend>
            {g.shots.map((s) => {
              const cell = draft?.shots[s.id];
              const queued = items.filter((i) => i.key === s.id && i.state !== "done");
              const max = s.max ?? PHOTO_CHECKLIST_LIMITS.defaultMaxPhotos;
              const na = cell?.na === true;
              const sid = `${gid}-${s.id}`;
              const full = (cell?.photos.length ?? 0) + queued.filter((i) => i.state !== "failed").length >= max;
              return (
                <div key={s.id} className="space-y-2" data-testid={`checklist-shot-${s.id}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span id={`${sid}-label`} className="text-sm font-medium">
                      {s.label}
                      {s.required === false && <span className="ml-1 text-xs font-normal text-muted-foreground">optional</span>}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {na ? "N/A" : `${cell?.photos.length ?? 0} of ${max} photos`}
                    </span>
                  </div>
                  {(cell?.photos.length ?? 0) > 0 && (
                    <ul className="flex flex-wrap gap-2" aria-label={`Photos of ${s.label}`}>
                      {cell!.photos.map((p) => (
                        <li key={p.path} className="w-24 space-y-1">
                          <div className="relative size-16">
                            {photoThumb(p)}
                            {editable && (
                              <button
                                type="button"
                                aria-label={`Remove ${p.name} from ${s.label}`}
                                className="group absolute left-16 top-0 flex size-11 items-center justify-center sm:left-auto sm:-right-2 sm:-top-2 sm:size-6"
                                onClick={() => {
                                  forget(p.path);
                                  dropDevice([uidByPath.get(p.path)]);
                                  edit((v) => removePhoto(v, s.id, p.path));
                                }}
                              >
                                <span className="flex size-6 items-center justify-center rounded-full border bg-background shadow-xs group-hover:bg-accent group-focus-visible:ring-2 group-focus-visible:ring-ring">
                                  <XIcon className="size-3.5" />
                                </span>
                              </button>
                            )}
                          </div>
                          {editable ? (
                            <RemarkInput
                              key={`${epoch}-${p.path}`}
                              label={`Remark on ${p.name} in ${s.label}`}
                              value={p.remark ?? ""}
                              placeholder="Remark"
                              className="px-1.5 text-xs"
                              onCommit={(text) => edit((v) => setPhotoRemark(v, s.id, p.path, text))}
                            />
                          ) : (
                            p.remark && <p className="break-words text-xs text-muted-foreground">{p.remark}</p>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                  {queued.length > 0 && (
                    <ul className="space-y-1" aria-label={`Uploads for ${s.label}`}>
                      {queued.map((i) => (
                        <UploadRow key={i.id} item={i} offline={!online} onRetry={() => queue.retry(i.id)} onRemove={() => {
                          queue.remove(i.id);
                          dropDevice([i.uid]);
                        }} />
                      ))}
                    </ul>
                  )}
                  {editable && (
                    <div className="flex flex-wrap items-center gap-2">
                      {!na && (
                        <>
                          <Button variant="outline" size="sm" className={TARGET} disabled={full} onClick={() => inputs.current.get(s.id)?.click()}>
                            <CameraIcon className="size-4" aria-hidden />
                            Add photo
                          </Button>
                          <input
                            ref={(el) => {
                              if (el) inputs.current.set(s.id, el);
                              else inputs.current.delete(s.id);
                            }}
                            type="file"
                            accept={ACCEPT}
                            multiple={max > 1}
                            className="hidden"
                            tabIndex={-1}
                            aria-hidden
                            data-testid={`checklist-file-${s.id}`}
                            onChange={(e) => {
                              addFiles(s, e.target.files);
                              e.target.value = "";
                            }}
                          />
                        </>
                      )}
                      {s.allowNa !== false && (
                        <label className={cn("flex cursor-pointer items-center gap-2 px-1 text-sm", TARGET)}>
                          <input
                            type="checkbox"
                            className="size-5 sm:size-4"
                            checked={na}
                            onChange={(e) => {
                              const on = e.target.checked;
                              if (on && ((cell?.photos.length ?? 0) > 0 || queued.length > 0)) setNaAsk({ id: s.id, label: s.label });
                              else edit((v) => setNa(v, s.id, on));
                            }}
                          />
                          N/A
                        </label>
                      )}
                    </div>
                  )}
                  {editable && (na || (cell?.photos.length ?? 0) > 0) && (
                    <RemarkInput
                      key={`${epoch}-${s.id}`}
                      label={`Remark on ${s.label}`}
                      value={cell?.remark ?? ""}
                      placeholder={na ? "Why is this N/A?" : "Remark on this shot"}
                      className="px-2 text-sm"
                      onCommit={(text) => edit((v) => setShotRemark(v, s.id, text))}
                    />
                  )}
                  {!editable && cell?.remark && <p className="break-words text-xs text-muted-foreground">{cell.remark}</p>}
                  {shotError[s.id] && (
                    <p role="alert" className="text-xs text-destructive">
                      {shotError[s.id]}
                    </p>
                  )}
                </div>
              );
            })}
            {earlier?.find((x) => x.id === g.id) && (
              <div data-testid={`checklist-compare-${g.id}`} className="space-y-2 rounded-md bg-muted p-2">
                <p className="text-xs font-medium text-muted-foreground">
                  Earlier photos
                  {earlier.find((x) => x.id === g.id)?.verdict && <> (verdict {earlier.find((x) => x.id === g.id)?.verdict === "ok" ? "Ok" : "Not Ok"})</>}
                </p>
                {earlier.find((x) => x.id === g.id)?.shots.map((s) => (
                  <div key={s.id} className="space-y-1">
                    <span className="text-xs">
                      {s.label}
                      {s.na && <span className="ml-1 text-muted-foreground">N/A</span>}
                    </span>
                    {s.photos.length > 0 && (
                      <ul className="flex flex-wrap gap-2" aria-label={`Earlier photos of ${s.label}`}>
                        {s.photos.map((p) => (
                          <li key={p.path}>{earlierThumb(p)}</li>
                        ))}
                      </ul>
                    )}
                    {s.remark && <p className="break-words text-xs text-muted-foreground">{s.remark}</p>}
                  </div>
                ))}
              </div>
            )}
            {g.verdict === true && (
              <div role="radiogroup" aria-label={`${g.title} verdict`} className="flex flex-wrap items-center gap-2 border-t pt-3">
                <span className="text-sm font-medium">Verdict</span>
                {(["ok", "not_ok"] as const).map((v) => (
                  <label
                    key={v}
                    className={cn(
                      "flex cursor-pointer items-center gap-2 rounded-md border px-3 text-sm",
                      TARGET,
                      verdict === v && (v === "ok" ? "border-success bg-success-subtle" : "border-destructive bg-destructive/10"),
                      !editable && "cursor-default",
                    )}
                  >
                    <input
                      type="radio"
                      className="size-5 sm:size-4"
                      name={`${gid}-verdict`}
                      checked={verdict === v}
                      disabled={!editable}
                      onChange={() => edit((d) => setVerdict(d, g.id, v))}
                    />
                    {v === "ok" ? "Ok" : "Not Ok"}
                  </label>
                ))}
                {editable && verdict && (
                  <Button variant="ghost" size="sm" className={TARGET} onClick={() => edit((d) => setVerdict(d, g.id, null))}>
                    Clear
                  </Button>
                )}
              </div>
            )}
          </fieldset>
        );
      })}

      {showShortfalls && shortfalls.length > 0 && (
        <div data-testid={`checklist-missing-${name}`} className="text-sm">
          <p className="font-medium">Still to do</p>
          <ul className="list-disc pl-5 text-muted-foreground">
            {shortfalls.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        </div>
      )}

      {editable && (
        <p role="status" aria-live="polite" className="min-h-4 text-xs text-muted-foreground">
          {uploadStatusText({ pending, failed, online })}
        </p>
      )}

      {footer}
      <AlertDialog open={naAsk !== null} onOpenChange={(o) => !o && setNaAsk(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Mark {naAsk?.label} as N/A?</AlertDialogTitle>
            <AlertDialogDescription>This removes the photos of this shot from the checklist (until you save, you can discard the change).</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep photos</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!naAsk) return;
                const id = naAsk.id;
                queue.items().filter((i) => i.key === id).forEach((i) => {
                  queue.remove(i.id);
                  dropDevice([i.uid]);
                });
                (draft?.shots[id]?.photos ?? []).forEach((p) => {
                  forget(p.path);
                  dropDevice([uidByPath.get(p.path)]);
                });
                edit((v) => setNa(v, id, true));
                setNaAsk(null);
              }}
            >
              Mark N/A
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** A remark input that keeps its own text while typing and hands the trimmed text over on blur. */
function RemarkInput({ label, value, placeholder, className, onCommit }: { label: string; value: string; placeholder: string; className?: string; onCommit: (text: string) => void }) {
  const [text, setText] = React.useState(value);
  const [seen, setSeen] = React.useState(value);
  if (seen !== value) {
    setSeen(value);
    setText(value);
  }
  return (
    <input
      aria-label={label}
      maxLength={PHOTO_CHECKLIST_LIMITS.remark}
      value={text}
      placeholder={placeholder}
      className={cn("w-full rounded-md border bg-background", TARGET, className)}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => text.trim() !== value && onCommit(text.trim())}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          if (text.trim() !== value) onCommit(text.trim());
        }
      }}
    />
  );
}

function UploadRow({ item, offline, onRetry, onRemove }: { item: QueueItem<unknown>; offline: boolean; onRetry: () => void; onRemove: () => void }) {
  return (
    <li className="flex items-center gap-2 text-sm" data-state={item.state}>
      <span className="min-w-0 flex-1 truncate">{item.file.name}</span>
      {item.state === "failed" ? (
        <>
          <span role="alert" className="text-xs text-destructive">{item.error ?? "The upload failed."}</span>
          <Button variant="outline" size="sm" className={TARGET} onClick={onRetry}>
            <RotateCcwIcon className="size-3.5" aria-hidden />
            Retry
          </Button>
        </>
      ) : (
        <span className="text-xs text-muted-foreground">{item.state === "queued" ? (offline ? "Waiting for a connection…" : "Waiting…") : "Uploading…"}</span>
      )}
      <button type="button" aria-label={`Cancel ${item.file.name}`} className="flex size-11 items-center justify-center rounded-sm hover:bg-accent sm:size-8" onClick={onRemove}>
        <XIcon className="size-3.5" />
      </button>
    </li>
  );
}
