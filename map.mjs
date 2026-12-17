export function brainMap(notes, files) {
  const keywords = notes.map(lines =>
    new Set(lines.join(' ').toLowerCase().match(/[\p{L}]{4,}/gu)))
  const links = []
  for (const [from, terms] of keywords.entries()) {
    for (let to = from + 1; to < keywords.length; to++) {
      const words = [...terms].filter(word => keywords[to].has(word))
        .sort((a, b) => b.length - a.length).slice(0, 5)
      if (words.length) links.push({ from, to, words })
    }
  }
  return { files, links }
}
