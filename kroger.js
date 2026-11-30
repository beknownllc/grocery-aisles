// Kroger settings and the guide-food -> Kroger product map.
// worker: URL of the Aisle Walk Kroger Worker (no secrets here; the access key is typed into the app once).
// products: foods.js id -> {upc, name, size}. Claude fills and edits this. Foods without an entry are matched
// by name at send time (best guess, shown to you before you check out).
window.KROGER={
  worker:"",
  products:{
  }
};
