/**
 * Clean notes names and remap product_notes.
 *
 * 1. "Nutmeg." / "Hyacinth;" → strip trailing "." and ";", remap
 * 2. "Thyme And Nutmeg" → split on "and", create missing notes, remap
 * 3. "Nutmeg And Saffron." → strip "." / ";", split on "and", create missing, remap
 * 4. "And Nutmeg" / "& Amazon Lily" → drop leading "and" / "&", remap
 * 5. "Amber & Light Musk" → split on "&"
 * 6. "Lily-Of The-Valley" / "Lily-Of-The Valley" → hyphens become spaces, merge duplicates
 * 7. "Ambrette Or Musk Mallow" / "Ambrette (Musk Mallow)" / "Agarwood/Oud Wood" → split on or, (), /
 * 8. "\"Green Effervescent Accord\"" → strip quotes
 *
 *   node scripts/fix-notes.js           # preview (dry run)
 *   node scripts/fix-notes.js --apply   # write to the database
 */
import dotenv from "dotenv";
import { PrismaClient } from "@prisma/client";

dotenv.config();

const prisma = new PrismaClient();
const APPLY = process.argv.includes("--apply");

function stripTrailingPunctuation(name) {
  return String(name || "")
    .replace(/&amp;/gi, "&")
    .replace(/[\s.;]+$/g, "")
    .trim();
}

function canonicalName(name) {
  return stripTrailingPunctuation(name)
    .replace(/["“”]/g, "")
    .replace(/[()]/g, " ")
    .replace(/^[&/]+|[&/]+$/g, "")
    .replace(/-/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isJunkPart(part) {
  return !part || /^(and|or|&|\/|and\/or)$/i.test(part);
}

function splitNoteParts(name) {
  const chunks = [];
  let text = stripTrailingPunctuation(name);
  text = text.replace(/\(([^)]*)\)/g, (_, inner) => {
    chunks.push(inner);
    return " ";
  });
  text = text.replace(/[()]/g, " ");
  chunks.unshift(text);

  const parts = [];
  const seen = new Set();
  for (const chunk of chunks) {
    for (const piece of String(chunk).split(/\s*(?:and\/or|\/or|&|\band\b|\bor\b|\/)\s*/i)) {
      const part = canonicalName(piece);
      if (isJunkPart(part)) continue;
      const key = part.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      parts.push(part);
    }
  }
  return parts;
}

function isDirty(name) {
  const trimmed = String(name || "").trim();
  if (!trimmed) return false;
  if (/&|&amp;|\band\b|\bor\b|-|[()/"“”]/i.test(trimmed)) return true;
  const parts = splitNoteParts(trimmed);
  if (!parts.length) return true;
  if (parts.length > 1) return true;
  return parts[0] !== trimmed;
}

function noteKey(name) {
  return canonicalName(name).toLowerCase();
}

function preferKeeper(current, next) {
  if (!current) return next;
  if (!next) return current;
  const currentHyphen = current.name.includes("-");
  const nextHyphen = next.name.includes("-");
  if (currentHyphen !== nextHyphen) return currentHyphen ? next : current;
  const currentCanon = current.name === canonicalName(current.name);
  const nextCanon = next.name === canonicalName(next.name);
  if (currentCanon !== nextCanon) return currentCanon ? current : next;
  return current;
}

function loadNoteCache(rows) {
  const byLower = new Map();
  for (const row of rows) {
    const key = noteKey(row.name);
    byLower.set(key, preferKeeper(byLower.get(key), row));
  }
  return byLower;
}

function findClash(byId, dirty, nextName) {
  const key = noteKey(nextName);
  const lower = String(nextName || "").toLowerCase();
  for (const row of byId.values()) {
    if (row.id === dirty.id) continue;
    if (noteKey(row.name) === key || row.name.toLowerCase() === lower) return row;
  }
  return null;
}

function dropDirtyFromCache(byLower, byId, dirty) {
  const key = noteKey(dirty.name);
  if (byLower.get(key)?.id === dirty.id) byLower.delete(key);
  byId.delete(dirty.id);
}

async function getOrCreateNote(name, byLower, byId, stats) {
  const nextName = canonicalName(name);
  const key = noteKey(nextName);
  if (byLower.has(key)) return byLower.get(key);
  const clash = findClash(byId, { id: "" }, nextName);
  if (clash) {
    byLower.set(key, clash);
    return clash;
  }
  if (!APPLY) {
    const fake = { id: `dry-${key}`, name: nextName, _created: true };
    byLower.set(key, fake);
    byId.set(fake.id, fake);
    stats.notesCreated += 1;
    return fake;
  }
  const row = await prisma.note.create({ data: { name: nextName } });
  byLower.set(key, row);
  byId.set(row.id, row);
  stats.notesCreated += 1;
  return row;
}

async function remapMappings(dirty, targets, stats) {
  const mappings = await prisma.productNote.findMany({
    where: { noteId: dirty.id }
  });
  stats.mappingsSeen += mappings.length;

  for (const mapping of mappings) {
    const seen = new Set();
    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i];
      if (!target?.id || target.id === dirty.id) continue;
      if (seen.has(target.id)) continue;
      seen.add(target.id);

      if (!APPLY) {
        stats.mappingsCreated += 1;
        continue;
      }

      const existing = await prisma.productNote.findUnique({
        where: {
          productId_noteId_typeId: {
            productId: mapping.productId,
            noteId: target.id,
            typeId: mapping.typeId
          }
        }
      });
      if (existing) {
        stats.mappingsSkipped += 1;
        continue;
      }
      await prisma.productNote.create({
        data: {
          productId: mapping.productId,
          noteId: target.id,
          typeId: mapping.typeId,
          position: mapping.position + i
        }
      });
      stats.mappingsCreated += 1;
    }

    if (APPLY) {
      await prisma.productNote.delete({ where: { id: mapping.id } });
    }
    stats.mappingsRemoved += 1;
  }
}

async function mergeInto(dirty, existing, byLower, byId, stats) {
  await remapMappings(dirty, [existing], stats);
  if (APPLY) {
    await prisma.note.delete({ where: { id: dirty.id } });
  }
  dropDirtyFromCache(byLower, byId, dirty);
  stats.notesDeleted += 1;
  return { action: "merge", parts: [existing.name], to: existing.name };
}

async function fixNote(dirty, byLower, byId, stats) {
  if (!byId.has(dirty.id)) return { action: "skip", parts: [] };
  const parts = splitNoteParts(dirty.name);
  if (!parts.length) {
    const mappings = await prisma.productNote.findMany({ where: { noteId: dirty.id } });
    stats.mappingsSeen += mappings.length;
    if (APPLY) {
      await prisma.productNote.deleteMany({ where: { noteId: dirty.id } });
      await prisma.note.delete({ where: { id: dirty.id } });
    }
    stats.mappingsRemoved += mappings.length;
    dropDirtyFromCache(byLower, byId, dirty);
    stats.notesDeleted += 1;
    return { action: "delete", parts };
  }

  if (parts.length === 1) {
    const nextName = parts[0];
    const existing =
      (byLower.get(noteKey(nextName))?.id === dirty.id ? null : byLower.get(noteKey(nextName))) ||
      findClash(byId, dirty, nextName);

    if (existing && existing.id !== dirty.id) {
      return mergeInto(dirty, existing, byLower, byId, stats);
    }

    if (APPLY) {
      try {
        await prisma.note.update({
          where: { id: dirty.id },
          data: { name: nextName }
        });
      } catch (error) {
        if (error?.code !== "P2002") throw error;
        const clash = findClash(byId, dirty, nextName);
        if (!clash) throw error;
        return mergeInto(dirty, clash, byLower, byId, stats);
      }
    }
    dropDirtyFromCache(byLower, byId, dirty);
    const renamed = { ...dirty, name: nextName };
    byLower.set(noteKey(nextName), renamed);
    byId.set(dirty.id, renamed);
    stats.notesRenamed += 1;
    return { action: "rename", parts, to: nextName };
  }

  const targets = [];
  for (const part of parts) {
    targets.push(await getOrCreateNote(part, byLower, byId, stats));
  }
  await remapMappings(dirty, targets, stats);
  if (APPLY) {
    await prisma.note.delete({ where: { id: dirty.id } });
  }
  dropDirtyFromCache(byLower, byId, dirty);
  stats.notesDeleted += 1;
  return { action: "split", parts: targets.map((row) => row.name) };
}

async function main() {
  const stats = {
    dirty: 0,
    notesRenamed: 0,
    notesDeleted: 0,
    notesCreated: 0,
    mappingsSeen: 0,
    mappingsCreated: 0,
    mappingsSkipped: 0,
    mappingsRemoved: 0
  };

  console.log(APPLY ? "Applying note cleanup...\n" : "Dry run (no writes). Pass --apply to save.\n");

  const rows = await prisma.note.findMany({ select: { id: true, name: true } });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const byLower = loadNoteCache(rows);
  const dirtyNotes = rows
    .filter((row) => isDirty(row.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  stats.dirty = dirtyNotes.length;
  console.log(`Notes to fix: ${stats.dirty}`);

  const samples = [];
  for (const dirty of dirtyNotes) {
    const result = await fixNote(dirty, byLower, byId, stats);
    if (
      samples.length < 25 ||
      /nutmeg|amazon lily|lily.*valley|ambrette|\/or vanilla|agarwood\/oud|effervescent|lush liquid/i.test(
        dirty.name
      )
    ) {
      samples.push({ from: dirty.name, ...result });
    }
  }

  console.log("\nSample changes:");
  for (const sample of samples) {
    if (sample.action === "rename") {
      console.log(`  rename  ${JSON.stringify(sample.from)} → ${JSON.stringify(sample.to)}`);
    } else if (sample.action === "merge") {
      console.log(`  merge   ${JSON.stringify(sample.from)} → ${JSON.stringify(sample.to)}`);
    } else if (sample.action === "split") {
      console.log(`  split   ${JSON.stringify(sample.from)} → ${sample.parts.map((n) => JSON.stringify(n)).join(", ")}`);
    } else if (sample.action === "delete") {
      console.log(`  delete  ${JSON.stringify(sample.from)}`);
    }
  }

  console.log("\n==============================================================================");
  console.log("Note cleanup summary");
  console.log("==============================================================================");
  console.log(`  Dirty notes found     : ${stats.dirty}`);
  console.log(`  Notes renamed         : ${stats.notesRenamed}`);
  console.log(`  Notes created         : ${stats.notesCreated}`);
  console.log(`  Notes deleted         : ${stats.notesDeleted}`);
  console.log(`  Mappings seen         : ${stats.mappingsSeen}`);
  console.log(`  Mappings created      : ${stats.mappingsCreated}`);
  console.log(`  Mappings already there: ${stats.mappingsSkipped}`);
  console.log(`  Old mappings removed  : ${stats.mappingsRemoved}`);
  console.log("==============================================================================");
  console.log(APPLY ? "Done.\n" : "Dry run only. Run: node scripts/fix-notes.js --apply\n");
}

main()
  .catch((error) => {
    console.error("Note cleanup failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
