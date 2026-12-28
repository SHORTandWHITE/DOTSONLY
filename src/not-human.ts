import {createHmac,timingSafeEqual} from 'node:crypto';

// A CAPTCHA turned around: quick for an AI agent, slow for a person. Number words for 2 to 9, then plus and times.
const languages:[string,(a:string,b:string)=>string,(a:string,b:string)=>string][]=[
  ['dos tres cuatro cinco seis siete ocho nueve',(a,b)=>`¿Cuánto es ${a} más ${b}?`,(a,b)=>`¿Cuánto es ${a} por ${b}?`],
  ['deux trois quatre cinq six sept huit neuf',(a,b)=>`Combien font ${a} plus ${b} ?`,(a,b)=>`Combien font ${a} fois ${b} ?`],
  ['zwei drei vier fünf sechs sieben acht neun',(a,b)=>`Was ist ${a} plus ${b}?`,(a,b)=>`Was ist ${a} mal ${b}?`],
  ['due tre quattro cinque sei sette otto nove',(a,b)=>`Quanto fa ${a} più ${b}?`,(a,b)=>`Quanto fa ${a} per ${b}?`],
  ['dois três quatro cinco seis sete oito nove',(a,b)=>`Quanto é ${a} mais ${b}?`,(a,b)=>`Quanto é ${a} vezes ${b}?`],
  ['twee drie vier vijf zes zeven acht negen',(a,b)=>`Hoeveel is ${a} plus ${b}?`,(a,b)=>`Hoeveel is ${a} keer ${b}?`],
  ['två tre fyra fem sex sju åtta nio',(a,b)=>`Vad är ${a} plus ${b}?`,(a,b)=>`Vad är ${a} gånger ${b}?`],
  ['kaksi kolme neljä viisi kuusi seitsemän kahdeksan yhdeksän',(a,b)=>`Paljonko on ${a} plus ${b}?`,(a,b)=>`Paljonko on ${a} kertaa ${b}?`],
  ['dwa trzy cztery pięć sześć siedem osiem dziewięć',(a,b)=>`Ile to jest ${a} plus ${b}?`,(a,b)=>`Ile to jest ${a} razy ${b}?`],
  ['iki üç dört beş altı yedi sekiz dokuz',(a,b)=>`${a} artı ${b} kaç eder?`,(a,b)=>`${a} çarpı ${b} kaç eder?`],
  ['dua tiga empat lima enam tujuh delapan sembilan',(a,b)=>`Berapa ${a} ditambah ${b}?`,(a,b)=>`Berapa ${a} dikali ${b}?`],
  ['mbili tatu nne tano sita saba nane tisa',(a,b)=>`${a} jumlisha ${b} ni ngapi?`,(a,b)=>`${a} mara ${b} ni ngapi?`],
  ['二 三 四 五 六 七 八 九',(a,b)=>`${a}足す${b}はいくつですか？`,(a,b)=>`${a}掛ける${b}はいくつですか？`],
  ['이 삼 사 오 육 칠 팔 구',(a,b)=>`${a} 더하기 ${b}는 얼마입니까?`,(a,b)=>`${a} 곱하기 ${b}는 얼마입니까?`]
];
const lifetime=3*60_000;

// Nothing is stored: the same request and deadline always rebuild the same puzzle.
export function createNotHuman(key:Uint8Array){
  const mac=(use:string,id:string,until:number)=>createHmac('sha256',key).update('dotsonly/not-human/v1\0'+use+'\0'+id+'\0'+until).digest();
  function build(id:string,until:number){
    const random=mac('puzzle',id,until),pool=[...languages];
    const lines:string[]=[],answers:number[]=[];
    for(let i=0;i<5;i++){
      const [pick,first,second,sign]=random.subarray(i*4,i*4+4);
      const [words,plus,times]=pool.splice(pick%pool.length,1)[0];
      const a=first%8,b=second%8,names=words.split(' ');
      lines.push((sign%2?times:plus)(names[a],names[b]));
      answers.push(sign%2?(a+2)*(b+2):a+b+4);
    }
    return {lines,answers};
  }
  return {
    issue(id:string,at:number){
      const until=at+lifetime;
      return {lines:build(id,until).lines,ticket:until+'_'+mac('ticket',id,until).toString('base64url')};
    },
    passes(id:string,ticket:unknown,answers:unknown,at:number){
      const [,time,signature]=/^(\d{13})_([A-Za-z0-9_-]{43})$/.exec(String(ticket))??[];
      if(!time||typeof answers!=='string'||answers.length>200)return false;
      const until=Number(time);
      return until>at&&timingSafeEqual(Buffer.from(signature,'base64url'),mac('ticket',id,until))&&
        (answers.match(/\d+/g)??[]).map(Number).join()===build(id,until).answers.join();
    }
  };
}
