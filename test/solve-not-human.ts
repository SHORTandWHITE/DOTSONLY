// Stands in for a Dot that can read every language in the puzzle.
const numbers=[
  'dos deux zwei due dois twee två kaksi dwa iki dua mbili 二 이',
  'tres trois drei tre três drie kolme trzy üç tiga tatu 三 삼',
  'cuatro quatre vier quattro quatro fyra neljä cztery dört empat nne 四 사',
  'cinco cinq fünf cinque vijf fem viisi pięć beş lima tano 五 오',
  'seis six sechs sei zes sex kuusi sześć altı enam sita 六 육',
  'siete sept sieben sette sete zeven sju seitsemän siedem yedi tujuh saba 七 칠',
  'ocho huit acht otto oito åtta kahdeksan osiem sekiz delapan nane 八 팔',
  'nueve neuf neun nove negen nio yhdeksän dziewięć dokuz sembilan tisa 九 구'
].map(line=>line.split(' '));
const times=/ (?:por|fois|mal|per|vezes|keer|gånger|kertaa|razy|çarpı|dikali|mara|곱하기) |掛ける/;
export function solve(lines:string[]){
  return lines.map(line=>{
    // The Japanese and Korean words are single characters, so look for them on their own.
    const words=line.match(/[二三四五六七八九]|(?<!\p{L})[이삼사오육칠팔구](?=는?(?!\p{L}))|[^\P{L}二三四五六七八九]+/gu)??[];
    const [a,b]=words.flatMap(word=>{const i=numbers.findIndex(set=>set.includes(word));return i<0?[]:[i+2];});
    return times.test(line)?a*b:a+b;
  }).join(' ');
}
