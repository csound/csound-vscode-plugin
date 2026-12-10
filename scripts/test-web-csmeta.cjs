// Checks the <CsMeta> plugins block parsing of the web server (src/web/csmeta.ts) with the real
// tree-sitter-toml grammar, the port of parse_csmeta in csound-lsp. Run with npm run test-web-csmeta.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { Parser, Language } = require('web-tree-sitter');

const root = path.resolve(__dirname, '..');

function load(file) {
    const exports = {};
    const source = ts.transpileModule(fs.readFileSync(file, 'utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
    // csmeta.ts only takes types from web-tree-sitter; run in this realm, so deepEqual compares plain objects
    new Function('exports', 'require', source)(exports, () => ({}));
    return exports;
}

const {parseCsMeta, parseCsMetaPlugin, parseVersion, pluginAccepts} = load(path.join(root, 'src/web/csmeta.ts'));

(async () => {
    await Parser.init();
    const toml = new Parser();
    toml.setLanguage(await Language.load(require.resolve('@tree-sitter-grammars/tree-sitter-toml/tree-sitter-toml.wasm', {paths: [root]})));

    // entries
    assert.deepEqual(parseCsMetaPlugin('else'), {name: 'else', constraints: []});
    assert.deepEqual(parseCsMetaPlugin(' my-plug.x == 1.2.3 '), {name: 'my-plug.x', constraints: [['==', {major: 1, minor: 2, patch: 3}]]});
    const klib = parseCsMetaPlugin('klib>=0.1,<0.2');
    assert.deepEqual(klib.constraints, [['>=', {major: 0, minor: 1, patch: 0}], ['<', {major: 0, minor: 2, patch: 0}]]);
    for (const bad of ['', 'klib!=1.0', 'klib~=1.0', 'klib===1.0', 'klib>=', 'klib>=0.1,', 'klib 1.0', '-klib', 'klib>=1.0.0.1']) {
        assert.equal(typeof parseCsMetaPlugin(bad), 'string', `<${bad}> should be rejected`);
    }

    // constraints
    assert.ok(pluginAccepts(klib, parseVersion('0.1.0')));
    assert.ok(pluginAccepts(klib, parseVersion('0.1.9')));
    assert.ok(!pluginAccepts(klib, parseVersion('0.2.0')));
    assert.ok(!pluginAccepts(klib, parseVersion('0.0.9')));
    assert.ok(pluginAccepts(parseCsMetaPlugin('else'), parseVersion('9.9.9')));

    // block: the TOML text starts right after <CsMeta>, here at line 1 column 8
    const base = {row: 1, column: 8};
    let r = parseCsMeta(toml, '\nplugins = ["klib>=0.1,<0.2", "else", "x!=1", \'else\']\n', base);
    assert.deepEqual(r.plugins.map(p => p.name), ['klib', 'else']);
    assert.deepEqual([r.plugins[0].start, r.plugins[0].end], [{row: 2, column: 11}, {row: 2, column: 27}]);
    assert.equal(r.errors.length, 2);
    assert.equal(r.errors[0].message, 'Invalid version constraint for <x>: <!=1> (use == > >= < <=)');
    assert.deepEqual([r.errors[0].start, r.errors[0].end], [{row: 2, column: 37}, {row: 2, column: 43}]);
    assert.equal(r.errors[1].message, 'Duplicate plugin: <else>');

    // on the tag line, columns follow the tag
    r = parseCsMeta(toml, 'plugins = ["ok", "bad!"]', base);
    assert.deepEqual(r.errors[0].start, {row: 1, column: 25});

    r = parseCsMeta(toml, '\nplugins = ["klib"\n', base);
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0].message, /^Invalid CsMeta TOML/);

    r = parseCsMeta(toml, '\nplugins = 3\n', base);
    assert.match(r.errors[0].message, /must be an array of strings/);

    r = parseCsMeta(toml, '\nplugins = ["a"]\nplugins = ["b"]\n', base);
    assert.match(r.errors[0].message, /duplicate key/);

    // only the top-level key, as serde reads it
    r = parseCsMeta(toml, '\n[x]\nplugins = ["bad!"]\n', base);
    assert.deepEqual(r, {plugins: [], errors: []});

    r = parseCsMeta(toml, '\n\n', base);
    assert.deepEqual(r, {plugins: [], errors: []});

    // `/*<CsMeta> ... */` at the top of a legacy file, with the grammar wasm the extension bundles
    const localGrammar = path.resolve(root, '../csound-tree-sitter/tree-sitter-csound.wasm');
    const grammar = fs.existsSync(localGrammar) ? localGrammar : require.resolve('tree-sitter-csound/tree-sitter-csound.wasm', {paths: [root]});
    const csound = new Parser();
    csound.setLanguage(await Language.load(grammar));

    const udo = '/*<CsMeta>\nplugins = ["klib", "bad!"]\n*/\n#define G #0.5#\nopcode Foo, a, a\n  ain xin\n  xout ain\nendop\n';
    let tree = csound.parse(udo);
    assert.ok(!tree.rootNode.hasError, 'a .udo with the comment block and a macro parses without errors');
    const comment = tree.rootNode.children.find(n => n.type === 'csmeta_block_comment');
    const body = comment.childForFieldName('content');
    assert.equal(body.text, '\nplugins = ["klib", "bad!"]\n');
    r = parseCsMeta(toml, body.text, body.startPosition);
    assert.deepEqual(r.plugins.map(p => p.name), ['klib']);
    assert.deepEqual([r.errors[0].start, r.errors[0].end], [{row: 1, column: 19}, {row: 1, column: 25}]);

    // in a .csd the comment is not a csd_file child: the server skips it
    tree = csound.parse('/*<CsMeta>\nplugins = ["klib"]\n*/\n<CsoundSynthesizer>\n<CsInstruments>\ninstr 1\nendin\n</CsInstruments>\n</CsoundSynthesizer>\n');
    assert.ok(!tree.rootNode.hasError);
    assert.deepEqual(tree.rootNode.children.map(n => n.type), ['csmeta_block_comment', 'csd_file']);

    console.log('web CsMeta parsing: ok');
})().catch(error => {
    console.error(error);
    process.exit(1);
});
