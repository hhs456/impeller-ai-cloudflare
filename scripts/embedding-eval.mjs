// Offline evaluator. Only synthetic strings and exported test vectors are used.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const cases = [
  ["屋頂太陽能板把日照轉成電力，剩餘電力送回電網。","哪份筆記在談再生能源發電？","solar power generation"],
  ["明早乘高鐵到左營，再轉捷運去美麗島。","去高雄的交通安排","How do I reach Kaohsiung by train?"],
  ["雨季前請清除屋頂排水孔的落葉，以免積水。","下雨之前怎麼防止頂樓淹水？","prevent roof flooding"],
  ["離線編輯後，手動上傳變更，再從另一台裝置下載。","怎麼讓電腦和手機上的筆記一致？","sync notes between devices"],
  ["每週匯出一份唯讀封存，誤刪資料時可復原。","不小心刪除資料，可以從哪裡找回來？","restore a deleted document from backup"],
  ["麵糰冷藏發酵一夜，翌日整形烘烤。","做麵包要等多久？","overnight bread fermentation"],
  ["手機電池耗電快時，先檢查持續執行的背景程式。","為什麼手機續航縮短？","Android battery drain"],
  ["筆記向量使用餘弦相似度排名，詞彙不同也能找到相關段落。","沒有完全符合關鍵字也能搜尋嗎？","semantic retrieval with embeddings"],
];
export const fixture = {
  documents: cases.map(([text]) => text),
  queries: cases.flatMap(([,zh,en]) => [zh,en])
};

export function score({documents,queries}, reference) {
  const width = documents[0]?.length;
  if (documents.length !== cases.length || queries.length !== cases.length*2 ||
      !Number.isInteger(width) || width<2 || width>4096) throw Error("向量數量或維度不符");
  function unit(row) {
    if (!Array.isArray(row) || row.length!==width || !row.every(Number.isFinite)) throw Error("無效向量");
    const norm=Math.hypot(...row);
    if (!norm || !Number.isFinite(norm)) throw Error("無效長度");
    return row.map(v=>v/norm);
  }
  const dot=(a,b)=>a.reduce((s,v,i)=>s+v*b[i],0);
  const docs=documents.map(unit);
  const rank=(vectors)=>queries.map((q,i)=>{
    const query=unit(q);
    const scores=vectors.map(v=>dot(v,query));
    const expected=Math.floor(i/2);
    return 1+scores.filter((s,j)=>j!==expected && s>=scores[expected]).length;
  });
  function metrics(ranks) {
    const hit=(limit,language)=>ranks.filter((r,i)=>i%2===language && r<=limit).length/cases.length;
    return {zhTop1:hit(1,0),enTop1:hit(1,1),zhTop3:hit(3,0),enTop3:hit(3,1),
      mrr:ranks.reduce((s,r)=>s+1/r,0)/ranks.length};
  }
  const result={width,local:metrics(rank(docs))};
  if (reference) {
    if (reference.documents.length!==docs.length) throw Error("參考組筆數不符");
    const other=reference.documents.map(unit);
    result.crossDevice=metrics(rank(other));
    result.minimumCosine=Math.min(...docs.map((d,i)=>dot(d,other[i])));
  }
  return result;
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const load=file=>JSON.parse(readFileSync(file,"utf8"));
  const [, ,input,ref]=process.argv;
  console.log(JSON.stringify(input ? score(load(input),ref && load(ref)) : fixture,null,2));
}
