// Independent regression candidate; run from scripts/, or set BUSINESS_MANAGER_REPOSITORY when kept outside the repo.
const __path=require('node:path'), __fs=require('node:fs'), __os=require('node:os'), __assert=require('node:assert/strict');
const __repo=__path.resolve(process.env.BUSINESS_MANAGER_REPOSITORY || __path.join(__dirname,'..'));
const __out=__fs.mkdtempSync(__path.join(__os.tmpdir(),'business-manager-audit26-ai-period-'));
const {aiQuestionDateFilters}=require(__repo+'/src/ai-context');
const cases=[
  [
    "2026年3月1日至4月1日销售额",
    {
      "startDate": "2026-03-01",
      "endDate": "2026-04-01"
    }
  ],
  [
    "2026年3月1日至4月31日销售额",
    "AI_PERIOD_CONFIRMATION_REQUIRED"
  ],
  [
    "2026年3月到2026年5月销售额",
    {
      "startDate": "2026-03-01",
      "endDate": "2026-05-31"
    }
  ],
  [
    "前天销售额",
    {
      "startDate": "2026-10-06",
      "endDate": "2026-10-06"
    }
  ],
  [
    "今年十一月销售额",
    {
      "startDate": "2026-11-01",
      "endDate": "2026-11-30"
    }
  ],
  [
    "前年三月销量",
    {
      "startDate": "2024-03-01",
      "endDate": "2024-03-31"
    }
  ],
  [
    "上上周销售额",
    "AI_PERIOD_CONFIRMATION_REQUIRED"
  ],
  [
    "上上个月销售额",
    "AI_PERIOD_CONFIRMATION_REQUIRED"
  ],
  [
    "哪些客户欠款超过60天？",
    {}
  ],
  [
    "商品库存现状",
    {}
  ],
  [
    "2026年4月1日至3月1日销售额",
    "AI_PERIOD_CONFIRMATION_REQUIRED"
  ],
  [
    "去年第二季度销售额",
    {
      "startDate": "2025-04-01",
      "endDate": "2025-06-30"
    }
  ],
  [
    "过去三十天销售额",
    {
      "startDate": "2026-09-09",
      "endDate": "2026-10-08"
    }
  ],
  [
    "上一个月销售额",
    {
      "startDate": "2026-09-01",
      "endDate": "2026-09-30"
    }
  ]
];
const results=[];for(const[question,expected]of cases){let actual;try{actual=aiQuestionDateFilters(question,new Date('2026-10-08T12:00:00Z'),'Africa/Lagos');}catch(e){actual=e.code;}__assert.deepEqual(actual,expected,question);results.push({question,expected,actual});}
__fs.writeFileSync(__path.join(__out,'result.json'),JSON.stringify(results,null,2));console.log('AUDIT26_AI_PERIOD_INDEPENDENT_PASS '+__out);
