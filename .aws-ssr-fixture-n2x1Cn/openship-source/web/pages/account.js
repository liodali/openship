
export function getServerSideProps({ req, res }) {
  res.setHeader("Cache-Control", "public, s-maxage=600");
  res.setHeader("Set-Cookie", ["first=1; HttpOnly", "second=2; HttpOnly"]);
  return { props: { cookie: req.headers.cookie || "anonymous" } };
}
export default function Account({ cookie }) { return <main>{cookie}</main> }
