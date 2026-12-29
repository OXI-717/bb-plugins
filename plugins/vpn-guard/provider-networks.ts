/**
 * Networks that the APIs of model providers answer from. A provider that is hosted on a general
 * cloud, such as Cursor or Devin on AWS, has no fixed network and cannot be listed here.
 */
export const PROVIDER_NETWORKS:readonly (readonly [address:string,prefix:number,family:'ipv4'|'ipv6'])[]=[
  // Anthropic, inbound: https://platform.claude.com/docs/en/api/ip-addresses
  ['160.79.104.0',23,'ipv4'],['153.61.224.0',22,'ipv4'],['2607:6bc0::',48,'ipv6'],
  // Cloudflare, in front of OpenAI, ChatGPT, xAI and OpenCode: https://www.cloudflare.com/ips/
  ['103.21.244.0',22,'ipv4'],['103.22.200.0',22,'ipv4'],['103.31.4.0',22,'ipv4'],['104.16.0.0',13,'ipv4'],
  ['104.24.0.0',14,'ipv4'],['108.162.192.0',18,'ipv4'],['131.0.72.0',22,'ipv4'],['141.101.64.0',18,'ipv4'],
  ['162.158.0.0',15,'ipv4'],['172.64.0.0',13,'ipv4'],['173.245.48.0',20,'ipv4'],['188.114.96.0',20,'ipv4'],
  ['190.93.240.0',20,'ipv4'],['197.234.240.0',22,'ipv4'],['198.41.128.0',17,'ipv4'],
  ['2400:cb00::',32,'ipv6'],['2405:8100::',32,'ipv6'],['2405:b500::',32,'ipv6'],['2606:4700::',32,'ipv6'],
  ['2803:f800::',32,'ipv6'],['2a06:98c0::',29,'ipv6'],['2c0f:f248::',32,'ipv6'],
  // Google APIs, without customer addresses of Google Cloud and the public DNS resolvers
  // 8.8.8.8 and 8.8.4.4: https://www.gstatic.com/ipranges/goog.json
  ['64.233.160.0',19,'ipv4'],['66.102.0.0',20,'ipv4'],['66.249.64.0',19,'ipv4'],['72.14.192.0',18,'ipv4'],
  ['74.125.0.0',16,'ipv4'],['108.177.0.0',17,'ipv4'],['142.250.0.0',15,'ipv4'],['172.217.0.0',16,'ipv4'],
  ['172.253.0.0',16,'ipv4'],['173.194.0.0',16,'ipv4'],['192.178.0.0',15,'ipv4'],['209.85.128.0',17,'ipv4'],
  ['216.58.192.0',19,'ipv4'],['216.239.32.0',19,'ipv4'],
  ['2001:4860::',32,'ipv6'],['2404:6800::',32,'ipv6'],['2607:f8b0::',32,'ipv6'],['2800:3f0::',32,'ipv6'],
  ['2a00:1450::',32,'ipv6'],['2c0f:fb50::',32,'ipv6'],
];
