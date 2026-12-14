// Posts a thread: each post replies to the previous one, all under the first.
// posts: [{ name, text, image?, alt? }]
async function publishThread(agent, posts, { postWithImage, postText }) {
  let root = null;
  let parent = null;
  const urls = [];
  for (const p of posts) {
    const ref = root
      ? { root: { uri: root.uri, cid: root.cid }, parent: { uri: parent.uri, cid: parent.cid } }
      : undefined;
    const res = p.image
      ? await postWithImage(agent, p.text, p.image, p.alt, ref)
      : await postText(agent, p.text, ref);
    console.log(`${p.name}: ${res.url}`);
    urls.push(res.url);
    root = root || res;
    parent = res;
  }
  return urls;
}

module.exports = { publishThread };
