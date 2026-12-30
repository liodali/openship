
export function getStaticProps() { return { props: { label: "updated catalog" } }; }
export default function Catalog({ label }) { return <main>{label}</main> }
