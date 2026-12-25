import { describe, expect, it } from "vitest"
import { addonScanners } from "../../src/index"

type Files = Record<string, string>
const scanner = addonScanners.find((x) => x.id === "php-taint")!
async function run(files: Files) {
  const found = await scanner.run({ files: Object.keys(files), readFile: async (f: string) => files[f] ?? null, fileSize: async (f: string) => files[f]?.length ?? 0, log: () => {}, git: { blameAgeDays: async () => 0 } } as never)
  return found.map((i) => i.rule)
}
const f = (b: string): Files => ({ "a.php": `<?php\n${b}\n` })
const R = "use Symfony\\Component\\HttpFoundation\\Request;\n"
const T: [number, string, Files][] = [
 [1, "silex get + fetchAll", f(R + `$app = new Silex\\Application();\n$app->get('/', function (Request $request) use ($app) {\n $sort = $request->get('sort', 'id');\n $sql = "select * from sample order by \\"{$sort}\\"";\n return json_encode($app['db']->fetchAll($sql));\n});`)],
 [1, "fetchAllAssociative", f(R + `class A { public function b(Request $request) { $s = $request->query->get('s'); return $this->connection->fetchAllAssociative("select * from t where a = '" . $s . "'"); } }`)],
 [1, "fetchOne", f(R + `class A { public function b(Request $request) { $s = $request->query->get('s'); return $this->db->fetchOne("select * from t where a = '$s'"); } }`)],
 [0, "fetchAll with parameters", f(R + `class A { public function b(Request $request) { $s = $request->query->get('s'); return $this->connection->fetchAll("select * from t where a = ?", [$s]); } }`)],
 [0, "PDOStatement fetchAll(mode)", f(`$m = $_GET['m']; $s = $pdo->prepare('select 1'); $s->execute(); $r = $s->fetchAll($m);`)],
 [1, "pimcore addConditionParam", f(R + `class A { public function b(Request $request) { $v = $request->query->get('v'); $list = $this->repo()->getList(); $list->addConditionParam(sprintf('name LIKE "%%%s%%"', (string) $v)); return $list->getData(); } }`)],
 [0, "pimcore addConditionParam with value", f(R + `class A { public function b(Request $request) { $v = $request->query->get('v'); $list = $this->repo()->getList(); $list->addConditionParam('name LIKE ?', '%' . $v . '%'); return $list->getData(); } }`)],
 [1, "pimcore setCondition", f(R + `class A { public function b(Request $request) { $ids = $request->get('ids', []); $c = []; $c[] = 'id IN (' . implode(',', $ids) . ')'; $list = new Asset\\Listing(); $list->setCondition(implode(' AND ', $c)); return $list->load(); } }`)],
 [0, "pimcore setCondition with values", f(R + `class A { public function b(Request $request) { $list = new Asset\\Listing(); $list->setCondition('name = ?', [$request->get('n')]); return $list->load(); } }`)],
 [1, "key as a column", f(`$fields = ''; foreach ((array) $_POST['values'] as $column => $value) { $fields .= $column . ','; }\n$sql = "INSERT INTO people (" . mb_substr($fields, 0, -1) . ") VALUES (1)"; $db->query($sql);`)],
 [1, "key as a column, own query function", f(`function DBQuery($sql) { global $c; return pg_exec($c, $sql); }\nfunction save($values) { $fields = 'A,'; foreach ((array) $values['fields'] as $column => $value) { $fields .= $column . ','; }\n$sql = "INSERT INTO people "; $sql .= '(' . mb_substr($fields, 0, -1) . ') values (1)'; DBQuery($sql); }\nsave($_REQUEST['people']);`)],
 [1, "nukeviet get_string", f(`$listid = $nv_Request->get_string('listid', 'post'); $listid = explode(',', $listid); asort($listid);\n$q = $db->query('SELECT quantity FROM t WHERE listgroup="' . implode(',', $listid) . '"')->fetchColumn();`)],
 [1, "nukeviet get_title", f(`$a = $nv_Request->get_title('a', 'get', ''); $db->query("SELECT 1 FROM t WHERE a = '" . $a . "'");`)],
 [0, "nukeviet session", f(`$a = $nv_Request->get_string('a', 'session', ''); $db->query("SELECT 1 FROM t WHERE a = '" . $a . "'");`)],
 [0, "nukeviet get_int", f(`$a = $nv_Request->get_int('a', 'post', 0); $db->query('SELECT 1 FROM t WHERE a = ' . $a);`)],
 [0, "nukeviet quote", f(`$a = $nv_Request->get_string('a', 'post'); $db->query('SELECT 1 FROM t WHERE a = ' . $db->quote($a));`)],
 [1, "doctrine where pasted", f(R + `class A { public function b(Request $request) { $s = $request->get('s'); $qb = $this->em->createQueryBuilder(); $qb->select('u')->from('User', 'u')->where("u.name = '" . $s . "'"); return $qb->getQuery()->getResult(); } }`)],
 [1, "doctrine orderBy", f(R + `class A { public function b(Request $request) { $s = $request->get('s'); $qb = $this->em->createQueryBuilder(); $qb->select('u')->from('User', 'u')->orderBy('u.' . $s, 'ASC'); return $qb->getQuery()->getResult(); } }`)],
 [0, "doctrine parameter", f(R + `class A { public function b(Request $request) { $s = $request->get('s'); $qb = $this->em->createQueryBuilder(); $qb->select('u')->from('User', 'u')->where('u.name = :n')->setParameter('n', $s); return $qb->getQuery()->getResult(); } }`)],
 [1, "createQuery DQL", f(R + `class A { public function b(Request $request) { $s = $request->get('s'); return $this->em->createQuery("SELECT u FROM User u WHERE u.name = '$s'")->getResult(); } }`)],
 [1, "zend select where", f(`class A extends Zend_Controller_Action { function bAction() { $s = $this->_getParam('s'); $sel = $this->db->select()->from('t')->where("name = '" . $s . "'"); return $this->db->fetchAll($sel); } }`)],
 [0, "zend select where ?", f(`class A extends Zend_Controller_Action { function bAction() { $s = $this->_getParam('s'); $sel = $this->db->select()->from('t')->where("name = ?", $s); return $this->db->fetchAll($sel); } }`)],
 [1, "codeigniter where raw", f(`class A extends CI_Controller { function b() { $s = $this->input->get('s'); $this->db->where("name = '" . $s . "'"); return $this->db->get('t'); } }`)],
 [0, "codeigniter where", f(`class A extends CI_Controller { function b() { $s = $this->input->get('s'); $this->db->where('name', $s); return $this->db->get('t'); } }`)],
 [1, "adodb Execute", f(`$s = $_GET['s']; $r = $conn->Execute("SELECT 1 FROM t WHERE a = '" . $s . "'");`)],
 [1, "adodb GetOne", f(`$s = $_GET['s']; $r = $db->GetOne("SELECT 1 FROM t WHERE a = '" . $s . "'");`)],
 [1, "laravel DB::select", f(`use Illuminate\\Http\\Request;\nclass A { function b(Request $request) { return DB::select("select * from t where a = '" . $request->input('s') . "'"); } }`)],
 [1, "laravel orderByRaw", f(`use Illuminate\\Http\\Request;\nclass A { function b(Request $request) { return Post::query()->orderByRaw($request->input('s'))->get(); } }`)],
 [0, "laravel where", f(`use Illuminate\\Http\\Request;\nclass A { function b(Request $request) { return Post::where('a', $request->input('s'))->get(); } }`)],
 [1, "yii createCommand", f(`class A { function b() { $s = Yii::$app->request->get('s'); return Yii::$app->db->createCommand("SELECT * FROM t WHERE a = '" . $s . "'")->queryAll(); } }`)],
 [1, "yii andWhere pasted", f(`class A { function b() { $s = Yii::$app->request->get('s'); return User::find()->andWhere("name = '" . $s . "'")->all(); } }`)],
 [0, "yii andWhere array", f(`class A { function b() { $s = Yii::$app->request->get('s'); return User::find()->andWhere(['name' => $s])->all(); } }`)],
 [1, "medoo query", f(`$db = new Medoo\\Medoo([]); $db->query("SELECT 1 FROM t WHERE a = '" . $_GET['s'] . "'");`)],
 [1, "typo3 exec_SELECTquery", f(`$GLOBALS['TYPO3_DB']->exec_SELECTquery('*', 't', "a = '" . $_GET['s'] . "'");`)],
 [1, "joomla setQuery", f(`$db = JFactory::getDbo(); $s = JRequest::getVar('s'); $db->setQuery("SELECT * FROM t WHERE a = '" . $s . "'"); $r = $db->loadObjectList();`)],
 [1, "joomla input", f(`use Joomla\\CMS\\Factory; $db = Factory::getDbo(); $s = Factory::getApplication()->input->getString('s'); $q = $db->getQuery(true); $q->select('*')->from('t')->where("a = '" . $s . "'"); $db->setQuery($q);`)],
 [0, "joomla quote", f(`$db = JFactory::getDbo(); $s = JRequest::getVar('s'); $db->setQuery("SELECT * FROM t WHERE a = " . $db->quote($s)); $r = $db->loadObjectList();`)],
 [1, "magento where raw", f(`class A { function execute() { $s = $this->getRequest()->getParam('s'); $c = $this->resource->getConnection(); return $c->fetchAll("SELECT * FROM t WHERE a = '" . $s . "'"); } }`)],
 [1, "prestashop Db", f(`$s = Tools::getValue('s'); Db::getInstance()->executeS("SELECT * FROM t WHERE a = '" . $s . "'");`)],
 [0, "prestashop pSQL", f(`$s = Tools::getValue('s'); Db::getInstance()->executeS("SELECT * FROM t WHERE a = '" . pSQL($s) . "'");`)],
 [1, "drupal db_query", f(`function m() { $s = \\Drupal::request()->query->get('s'); return \\Drupal::database()->query("SELECT * FROM {t} WHERE a = '" . $s . "'")->fetchAll(); }`)],
 [1, "phpbb request_var", f(`$s = $request->variable('s', ''); $sql = "SELECT * FROM t WHERE a = '" . $s . "'"; $db->sql_query($sql);`)],
 [0, "phpbb escape", f(`$s = $request->variable('s', ''); $sql = "SELECT * FROM t WHERE a = '" . $db->sql_escape($s) . "'"; $db->sql_query($sql);`)],
 [1, "slim getQueryParams", f(`$app->get('/a', function ($request, $response) use ($pdo) { $s = $request->getQueryParams()['s']; $pdo->query("SELECT * FROM t WHERE a = '" . $s . "'"); return $response; });`)],
 [1, "slim args", f(`$app->get('/a/{s}', function ($request, $response, $args) use ($pdo) { $pdo->query("SELECT * FROM t WHERE a = '" . $args['s'] . "'"); return $response; });`)],
 [1, "flight / f3 PARAMS", f(`$f3->route('GET /a/@s', function ($f3, $params) { $f3->get('DB')->exec("SELECT * FROM t WHERE a = '" . $params['s'] . "'"); });`)],
]

describe("SQL through the database layers of PHP frameworks", () => {
  it.each(T)("%i %s", async (want, _name, files) => {
    expect((await run(files)).includes("php-taint-sqli")).toBe(!!want)
  })
})
