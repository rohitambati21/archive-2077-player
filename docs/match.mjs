export async function matchFiles(tracks, files, hash) {
  const candidates = new Map();
  for (const track of tracks) {
    if (!candidates.has(track.size_bytes)) candidates.set(track.size_bytes, new Map());
    candidates.get(track.size_bytes).set(track.sha256, track);
  }

  const matches = new Map();
  let unmatched = 0;
  let unreadable = 0;
  for (const file of files) {
    const sameSize = candidates.get(file.size);
    if (!sameSize) {
      unmatched++;
      continue;
    }
    let checksum;
    try {
      checksum = await hash(file);
    } catch {
      unreadable++;
      continue;
    }
    const track = sameSize.get(checksum);
    if (!track) {
      unmatched++;
      continue;
    }
    // Prefer the catalog filename when identical copies are present.
    if (!matches.has(track.id) || file.name === track.filename) matches.set(track.id, file);
  }
  return { matches, unmatched, unreadable };
}
