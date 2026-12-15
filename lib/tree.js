// Builds a browsable tree from the vault:
//
//   root
//   ├── My vault            (personal items, nested folders)
//   └── <Organization>      (nested collections)
//
// Bitwarden nests folders and collections by name ("IT/Servers/Prod"), so
// intermediate levels that don't exist as real collections are created as
// virtual nodes, the same way the Bitwarden clients do it.

export const PATH_SEP = ' › ';

function splitPath(name) {
    return (name ?? '').split('/').map(s => s.trim()).filter(Boolean);
}

function byName(a, b) {
    return (a.name ?? '').localeCompare(b.name ?? '');
}

function makeNode(key, kind, name, parent) {
    return {key, kind, name, parent, children: [], items: [], count: 0, ids: new Set()};
}

/**
 * @param {object[]} items  vault items, already sorted by name
 * @returns {{root: object, nodes: Map<string, object>, hasOrgs: boolean}}
 */
export function buildTree(items, orgs = [], collections = [], folders = []) {
    const nodes = new Map();
    const root = makeNode('root', 'root', 'Vault', null);
    nodes.set(root.key, root);

    const register = node => {
        nodes.set(node.key, node);
        return node;
    };

    // Create (or reuse) one node per path segment below `base`.
    const ensurePath = (prefix, kind, base, segments) => {
        let parent = base;
        let path = '';
        for (const seg of segments) {
            path = path ? `${path}/${seg}` : seg;
            const key = `${prefix}:${path}`;
            let node = nodes.get(key);
            if (!node) {
                node = register(makeNode(key, kind, seg, parent));
                parent.children.push(node);
            }
            parent = node;
        }
        return parent;
    };

    // Personal vault + folders
    const personal = register(makeNode('personal', 'personal', 'My vault', root));
    const folderNodes = new Map();
    for (const f of [...folders].sort(byName)) {
        const segs = splitPath(f.name);
        if (f.id && segs.length) {
            const node = ensurePath('folder', 'folder', personal, segs);
            node.folderId = f.id;
            folderNodes.set(f.id, node);
        }
    }

    // Organizations + collections
    const orgNodes = new Map();
    for (const o of [...orgs].sort(byName))
        orgNodes.set(o.id, Object.assign(register(makeNode(`org:${o.id}`, 'org', o.name, root)), {orgId: o.id}));

    const collectionNodes = new Map();
    for (const c of [...collections].sort(byName)) {
        const org = orgNodes.get(c.organizationId);
        const segs = splitPath(c.name);
        if (org && segs.length) {
            const node = ensurePath(`col:${org.key}`, 'collection', org, segs);
            Object.assign(node, {collectionId: c.id, orgId: c.organizationId});
            collectionNodes.set(c.id, node);
        }
    }

    // Place items. An item in several collections appears in each of them.
    for (const item of items) {
        const locations = [];
        if (item.organizationId) {
            const cols = (item.collectionIds ?? []).map(id => collectionNodes.get(id)).filter(Boolean);
            if (cols.length)
                locations.push(...cols);
            else if (orgNodes.has(item.organizationId))
                locations.push(orgNodes.get(item.organizationId));
        } else {
            locations.push(folderNodes.get(item.folderId) ?? personal);
        }
        for (const node of locations)
            node.items.push(item);
        item._locations = locations;
    }

    // Recursive unique counts; sort children by name.
    const finish = node => {
        if (node !== root) // keep "My vault" first, then organizations
            node.children.sort(byName);
        for (const item of node.items)
            node.ids.add(item.id);
        for (const child of node.children) {
            for (const id of finish(child))
                node.ids.add(id);
        }
        node.count = node.ids.size;
        return node.ids;
    };

    if (personal.items.length || personal.children.length)
        root.children.push(personal);
    root.children.push(...orgNodes.values());
    finish(root);

    return {root, nodes, hasOrgs: orgNodes.size > 0};
}

/** ["Acme", "IT", "Servers"] */
export function nodePath(node) {
    const parts = [];
    for (let n = node; n && n.kind !== 'root'; n = n.parent)
        parts.unshift(n.name);
    return parts;
}

/** Short location for list subtitles, e.g. "Acme › IT +1". Empty for unfiled personal items. */
export function locationLabel(item) {
    const locations = item._locations ?? [];
    const first = locations[0];
    if (!first || first.kind === 'personal')
        return '';
    let text = nodePath(first).join(PATH_SEP);
    if (locations.length > 1)
        text += ` +${locations.length - 1}`;
    return text;
}

/** All location names, for search matching. */
export function locationSearchText(item) {
    return (item._locations ?? []).map(n => nodePath(n).join(' ')).join('\n');
}
