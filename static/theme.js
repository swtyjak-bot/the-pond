(function () {
  var t = localStorage.getItem("pond_theme") || "pond";
  document.documentElement.setAttribute("data-theme", t);
})();
