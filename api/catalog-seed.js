// Approved base menu, followed by legacy sections whose prices were not changed.
export const seedCategories = [
  ["chicken-shawarma", "Kycklingshawarma"], ["meat-shawarma", "Köttshawarma – Nötkött"],
  ["kebab", "Kebab"], ["falafel", "Falafel"], ["pizza", "Pizza"],
  ["grill", "Grillrätter"], ["manaqish", "Manakish"], ["crispy-broasted", "Friterad kyckling – Crispy & Broasted"],
  ["grilled-chicken", "Grillad kyckling"], ["mandi", "Mandi"],
  ["offers", "Erbjudanden"], ["sfiha", "Sfiha"], ["salads", "Meze & Sallader"],
  ["drinks", "Drycker"], ["sauces", "Såser"],
];

// category, stable ID suffix, display name, SEK, description
export const seedProducts = [
  ["chicken-shawarma","wrap","Shawarma rulle",70],
  ["chicken-shawarma","arabic","Arabisk shawarma",125],
  ["chicken-shawarma","plate","Shawarma tallrik",125],
  ["chicken-shawarma","iraqi-bread","Shawarma i irakiskt bröd",70],
  ["chicken-shawarma","rizo","Rizo kyckling",99],
  ["meat-shawarma","wrap","Shawarma rulle",80],
  ["meat-shawarma","arabic","Arabisk shawarma",135],
  ["meat-shawarma","plate","Shawarma tallrik",140],
  ["meat-shawarma","iraqi-bread","Shawarma i irakiskt bröd",80],
  ["meat-shawarma","rizo","Rizo nötkött",99],
  ["kebab","wrap","Kebab rulle",75], ["kebab","plate","Kebab tallrik",125],
  ["falafel","wrap","Falafel rulle",50], ["falafel","plate","Falafel tallrik",100],
  ["pizza","01-margherita","Margherita",110,"Tomatsås, ost"],
  ["pizza","02-vesuvio","Vesuvio",110,"Kycklingskinka"],
  ["pizza","03-capricciosa","Capricciosa",110,"Kycklingskinka, champinjoner"],
  ["pizza","04-bussola","Bussola",110,"Kycklingskinka, räkor"],
  ["pizza","05-hawaii","Hawaii",110,"Kycklingskinka, ananas"],
  ["pizza","06-quattro-formaggio","Quattro Formaggio",110,"Vitost, mozzarella, gouda, massdam"],
  ["pizza","07-funghi","Funghi",110,"Champinjoner"],
  ["pizza","08-vegetariana","Vegetariana",110,"Färska tomater, paprika, oliver, champinjoner, majs"],
  ["pizza","09-al-tonno","Al Tonno",115,"Tonfisk, lök"],
  ["pizza","10-salami","Salami",115,"Salami (halal)"],
  ["pizza","11-paradiso","Paradiso",120,"Champinjoner, räkor, lök"],
  ["pizza","12-frutti-di-mare","Frutti di Mare",125,"Räkor, musslor, lök"],
  ["pizza","13-torino","Torino",120,"Räkor, tonfisk, lök"],
  ["pizza","14-tutti-frutti","Tutti Frutti",110,"Ananas, banan, curry"],
  ["pizza","15-vitello","Vitello",115,"Köttfärs, paprika, lök"],
  ["pizza","16-kebabpizza","Kebabpizza",125,"Kebabkött, feferoni, kebabsås"],
  ["pizza","17-super-kebabpizza","Super Kebabpizza",140,"Kebabkött, isbergssallad, färska tomater, gurka, lök, feferoni"],
  ["pizza","18-kycklingpizza","Kycklingpizza",125,"Kyckling, feferoni, sås"],
  ["pizza","19-super-kycklingpizza","Super Kycklingpizza",140,"Kyckling, isbergssallad, färska tomater, gurka, lök, feferoni"],
  ["pizza","20-ali-baba-pizza","Ali Baba Pizza",140,"Kyckling, kött, persiljasallad, lök, tomater"],
  ["pizza","21-super-ali-baba-pizza","Super Ali Baba Pizza",150,"Kyckling, kebab, isbergssallad, färska tomater, gurka, lök, feferoni"],
  ["pizza","22-tropicana-pizza","Tropicana Pizza",135,"Oxfilé, champinjoner, bearnaisesås"],
  ["pizza","23-marinara","Marinara",135,"Räkor, musslor, skinka, champinjoner"],
  ["grill","kebabspett","Kebabspett",140,"2 st spett"],
  ["grill","kebabspett-family","Kebabspett Familjebricka",499,"10 st spett"],
  ["grill","chicken-skewers","Kycklingspett",140,"2 st spett"],
  ["grill","chicken-skewers-family","Kycklingspett Familjebricka",499,"10 st spett"],
  ["grill","lamb-skewers","Lammspett",150,"2 st spett"],
  ["grill","lamb-skewers-family","Lammspett Familjebricka",600,"10 st spett"],
  ["grill","mix","Mixgrill",199,"1 kebabspett, 1 kycklingspett, 1 lammspett"],
  ["grill","mix-family","Mixgrill Familjebricka",650,"4 kebabspett, 4 kycklingspett, 4 lammspett"],
  ["manaqish","01-timjan","Timjan",30,"Timjan, olivolja"],
  ["manaqish","02-timjan-cheese","Timjan med ost",35],
  ["manaqish","03-timjan-vegetables","Timjan med grönsaker",35],
  ["manaqish","04-mixost","Mixost",35,"Vit ost, mozzarella"],
  ["manaqish","05-spicy-cheese","Stark med ost (Muhammara)",35],
  ["manaqish","06-labneh","Labneh",40,"Labneh, olivolja, mynta"],
  ["manaqish","07-olives","Oliver",40,"Oliver, ost"],
  ["manaqish","08-cheese-egg","Ost med ägg",40],
  ["manaqish","09-mortadella-cheese","Mortadella med ost",40],
  ["manaqish","10-meat-vegetables","Kött med grönsaker",40],
  ["manaqish","11-salami-cheese","Salami med ost",45],
  ["manaqish","12-tuna-cheese","Tonfisk med ost",45],
  ["manaqish","13-chicken-cheese","Kyckling med ost (Shish)",45],
  ["manaqish","14-meat-cheese","Kött med ost",45],
  ["manaqish","15-meat-egg","Kött med ägg",45],
  ["manaqish","16-qashta-honey","Qashta med honung",50],
  ["crispy-broasted","broasted","Broasted",125,"Halv kyckling, 4 bitar"],
  ["crispy-broasted","crispy","Crispy",125,"6 st krispiga kycklingfiléer"],
  ["crispy-broasted","broasted-bucket","Broasted Hink",200,"Hel kyckling, 8 bitar"],
  ["crispy-broasted","family-broasted","Family Broasted",380,"2 hela kycklingar, 16 bitar"],
  ["crispy-broasted","family-crispy","Family Crispy",389,"25 st krispiga kycklingfiléer"],
  ["grilled-chicken","half","Halv kyckling",125,"Pommes frites eller ris"],
  ["grilled-chicken","whole","Hel kyckling",180,"Pommes frites eller ris"],
  ["mandi","lamb","Lamm Mandi",150], ["mandi","chicken","Kyckling Mandi",135],
];

export const productId = (category, suffix) => `${category}-${suffix}`;

// Existing sections outside the approved base-price list retain their current display prices.
export const retainedProducts = [
  ["sfiha","meat-vegetables","Sfiha med kött och grönsaker",55],
  ["sfiha","meat-tahini","Sfiha med kött och tahini",59],
  ["sfiha","lahm-bi-ajin","Lahm bi ajin",55],
  ["sfiha","sambousek-cheese","Sambousek med ost",35],
  ["sfiha","sambousek-meat","Sambousek med kött",39],
  ["sfiha","asawer","Asawer",45],
  ["salads","tabbouleh","Tabbouleh",75], ["salads","fattoush","Fattoush",75],
  ["salads","baba-ganoush","Baba ganoush",75], ["salads","hummus","Hummus",65],
  ["salads","fries","Pommes frites",49], ["salads","fried-kibbeh","Friterad kibbeh",35],
  ["salads","grilled-kibbeh","Grillad kibbeh",45], ["salads","tripoli-kibbeh","Tripolisk kibbeh",45],
  ["drinks","coca-cola","Coca-Cola",25], ["drinks","coca-cola-zero","Coca-Cola Zero",25],
  ["drinks","pepsi","Pepsi",25], ["drinks","pepsi-max","Pepsi Max",25],
  ["drinks","fanta-orange","Fanta Orange",25], ["drinks","fanta-exotic","Fanta Exotic",25],
  ["drinks","sprite","Sprite",25], ["drinks","7up","7UP",25],
  ["drinks","powerking","Powerking",30], ["drinks","vimto","Vimto",30],
  ["drinks","water","Vatten",20],
  ["sauces","garlic","Vitlökssås",15], ["sauces","hot","Stark sås",15],
  ["sauces","curry","Currysås",15], ["sauces","bearnaise","Bearnaisesås",15],
];

export function seedOptionsFor(category, suffix, baseSek) {
  const groups = [];
  if (suffix === "arabic" && ["chicken-shawarma", "meat-shawarma"].includes(category)) {
    groups.push({ id: "size", name: "Storlek", kind: "single", required: true,
      options: [["regular", "Vanlig", 0], ["xl", "XL", (category === "chicken-shawarma" ? 200 : 220) - baseSek]] });
  }
  if (category === "grill" || category === "grilled-chicken") {
    groups.push({ id: "side", name: "Tillbehör", kind: "single", required: true,
      options: [["fries", "Pommes frites", 0], ["rice", "Ris", 0]] });
  }
  if (["chicken-shawarma", "meat-shawarma", "falafel", "kebab", "grill", "crispy-broasted", "offers"].includes(category)) {
    groups.push({ id: "extras", name: "Extra tillval", kind: "multiple", required: false,
      options: [["garlic", "Extra vitlökssås", 15], ["hot", "Extra stark sås", 15], ["fries", "Extra pommes", 15]] });
  } else if (["pizza", "manaqish"].includes(category)) {
    groups.push({ id: "extras", name: "Extra tillval", kind: "multiple", required: false,
      options: [["cheese", "Extra ost", 15]] });
  }
  if (["chicken-shawarma", "meat-shawarma", "falafel", "kebab", "grill", "crispy-broasted", "offers", "pizza", "manaqish", "sfiha"].includes(category)) {
    groups.push({ id: "drink", name: "Välj dryck", kind: "single", required: false,
      options: ["Coca-Cola", "Coca-Cola Zero", "Pepsi", "Fanta Orange", "Fanta Exotic", "Sprite", "Vatten"].map((name, index) => [`drink-${index}`, name, 15]) });
  }
  return groups;
}
