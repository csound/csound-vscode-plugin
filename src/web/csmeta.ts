// <CsMeta> plugins block (csound/csound#3792): `plugins = ["klib>=0.1,<0.2", "else"]`.
// Port of parse_csmeta / parse_csmeta_plugin in csound-lsp/src/resolve_pulgins.rs; the TOML text is read
// with the tree-sitter-toml parser the server already loads for highlighting.
import { Node, Parser, Point } from "web-tree-sitter";

export type VersionOp = "==" | "<" | ">" | "<=" | ">=";

export interface PVersion {
    major: number;
    minor: number;
    patch: number;
};

export interface CsMetaPlugin {
    name: string;
    // all must hold; empty = any version
    constraints: [VersionOp, PVersion][];
    // the entry, quotes included, in document coordinates
    start: Point;
    end: Point;
};

export interface CsMetaError {
    start: Point;
    end: Point;
    message: string;
};

const PLUGIN_NAME = /^\s*([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(.*?)\s*$/;
const CONSTRAINT = /^(==|>=|<=|>|<)\s*([0-9]+(?:\.[0-9]+){0,2})$/;

// as PVersion::new: missing components are 0
export function parseVersion(version: string): PVersion {
    const [major, minor, patch] = version.replace(/^v/, "").split(".").map(c => parseInt(c, 10) || 0);
    return { major: major ?? 0, minor: minor ?? 0, patch: patch ?? 0 };
}

function compareVersions(a: PVersion, b: PVersion): number {
    return (a.major - b.major) || (a.minor - b.minor) || (a.patch - b.patch);
}

export function versionMatches(op: VersionOp, installed: PVersion, reference: PVersion): boolean {
    const c = compareVersions(installed, reference);
    switch (op) {
        case "==": return c === 0;
        case "<": return c < 0;
        case ">": return c > 0;
        case "<=": return c <= 0;
        case ">=": return c >= 0;
    }
}

export function pluginAccepts(plugin: CsMetaPlugin, installed: PVersion): boolean {
    return plugin.constraints.every(([op, reference]) => versionMatches(op, installed, reference));
}

// "klib", "klib==1.2.0", "klib >= 0.1, < 0.2": name and constraints, or the error message
export function parseCsMetaPlugin(spec: string): { name: string, constraints: [VersionOp, PVersion][] } | string {
    const caps = PLUGIN_NAME.exec(spec);
    if (!caps) {
        return `Invalid plugin name: <${spec.trim()}>`;
    }
    const name = caps[1];
    const rest = caps[2];

    const constraints: [VersionOp, PVersion][] = [];
    if (rest === "") {
        return { name, constraints };
    }

    for (const part of rest.split(",").map(p => p.trim())) {
        const c = CONSTRAINT.exec(part);
        if (!c) {
            return `Invalid version constraint for <${name}>: <${part}> (use == > >= < <=)`;
        }
        constraints.push([c[1] as VersionOp, parseVersion(c[2])]);
    }
    return { name, constraints };
}

// a TOML string node without its quotes
function tomlStringValue(node: Node): string {
    const text = node.text;
    if (text.startsWith('"""') || text.startsWith("'''")) {
        return text.slice(3, -3);
    }
    if (text.startsWith("'")) {
        return text.slice(1, -1);
    }
    try {
        return JSON.parse(text);
    } catch {
        return text.slice(1, -1);
    }
}

// a position of the TOML text, which starts at `base` in the document
function toDocument(point: Point, base: Point): Point {
    return point.row === 0
        ? { row: base.row, column: base.column + point.column }
        : { row: base.row + point.row, column: point.column };
}

function firstError(node: Node): Node | null {
    if (node.type === "ERROR" || node.isMissing) {
        return node;
    }
    for (const child of node.children) {
        if (child && child.hasError) {
            return firstError(child) ?? child;
        }
        if (child?.isMissing) {
            return child;
        }
    }
    return null;
}

// `content` is the text between <CsMeta> and </CsMeta>, starting at `base` in the document
export function parseCsMeta(tomlParser: Parser, content: string, base: Point): { plugins: CsMetaPlugin[], errors: CsMetaError[] } {
    const plugins: CsMetaPlugin[] = [];
    const errors: CsMetaError[] = [];
    const error = (node: Node, message: string) => errors.push({
        start: toDocument(node.startPosition, base),
        end: toDocument(node.endPosition, base),
        message
    });

    const tree = tomlParser.parse(content);
    if (!tree) {
        return { plugins, errors };
    }

    try {
        const root = tree.rootNode;
        if (root.hasError) {
            error(firstError(root) ?? root, "Invalid CsMeta TOML: syntax error");
            return { plugins, errors };
        }

        // only the top-level `plugins` key, as serde reads it
        const pairs = root.namedChildren.filter((n): n is Node => n?.type === "pair");
        const pluginPairs = pairs.filter(p => {
            const key = p.namedChildren[0];
            return key?.type === "bare_key" && key.text === "plugins" ||
                (key?.type === "quoted_key" && tomlStringValue(key) === "plugins");
        });
        if (pluginPairs.length === 0) {
            return { plugins, errors };
        }
        if (pluginPairs.length > 1) {
            error(pluginPairs[1], "Invalid CsMeta TOML: duplicate key `plugins`");
            return { plugins, errors };
        }

        const value = pluginPairs[0].namedChildren[1];
        if (!value || value.type !== "array" || value.namedChildren.some(n => n?.type !== "string")) {
            error(value ?? pluginPairs[0], "Invalid CsMeta TOML: `plugins` must be an array of strings");
            return { plugins, errors };
        }

        for (const entry of value.namedChildren) {
            if (!entry) { continue; }
            const parsed = parseCsMetaPlugin(tomlStringValue(entry));
            if (typeof parsed === "string") {
                error(entry, parsed);
            } else if (plugins.some(p => p.name === parsed.name)) {
                error(entry, `Duplicate plugin: <${parsed.name}>`);
            } else {
                plugins.push({
                    ...parsed,
                    start: toDocument(entry.startPosition, base),
                    end: toDocument(entry.endPosition, base)
                });
            }
        }
    } finally {
        tree.delete();
    }

    return { plugins, errors };
}
